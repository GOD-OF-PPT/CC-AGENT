import { useContext, useEffect, useRef, type ReactNode } from 'react';
import { Badge, Banner, Button } from '../../../components/ui/primitives';
import { hasActiveConfirmArm, useKeyedConfirmArm } from '../../../components/ui/ConfirmArm';
import type {
  CcAgentSelfOptimizationStatus,
  ProjectOptimizationRunItem,
} from '../../../lib/api';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../../lib/useModalFocus';
import { SixRoleMiniBadges, SixRolePipelinePanel } from '../FeatureTreePipelinePanels';
import { OptimizationGateBadges, OptimizationMergeBlocked } from './SelfOptActionInbox';
import { getOptimizationMergeBlock, getOptimizationReviewGates, OptimizationReviewDiffContext } from './learningHelpers';
import {
  deriveRunAiSummaryFallback,
  deriveRunEpicSliceReceipts,
  deriveRunModuleTagsFallback,
  deriveRunTouchedFilesFallback,
  formatCompactRunHeadline,
  formatDateTimeSafe,
  formatHumanAuditDimension,
  formatModuleTagMeta,
  formatOptRunStatus,
  type SelfOptBusyScopes,
} from './types';

export interface SelfOptPipelineAndHistoryProps {
  selfOptStatus: CcAgentSelfOptimizationStatus | null;
  projectName: string;
  isResidentProject: boolean;
  hostOffline: boolean;
  hasActiveOptRun: boolean;
  pendingReviewRuns: ProjectOptimizationRunItem[];
  optimizationRuns: ProjectOptimizationRunItem[];
  optRunFilter: 'all' | 'ui_ux' | 'broad_discovery' | 'gate_failed';
  showAllOptRuns: boolean;
  expandedDiffRunId: string | null;
  loadingDiffRunId: string | null;
  rejectNoteByRunId: Record<string, string>;
  showHistoryRejectNoteRunId: string | null;
  quickFeedback: string;
  busyScopes: SelfOptBusyScopes;
  optTaskId: string | null;
  optTaskStatus: string | null;
  formatRunStatus: (status: string) => string;
  onChangeOptRunFilter: (next: 'all' | 'ui_ux' | 'broad_discovery' | 'gate_failed') => void;
  onToggleShowAllOptRuns: () => void;
  onToggleDiff: (runId: string) => void;
  renderDiffBox: (runId: string) => ReactNode;
  onJumpToProposal: (runId: string) => void;
  onSetShowHistoryRejectNoteRunId: (runId: string | null) => void;
  onChangeRejectNote: (runId: string, val: string) => void;
  onDisposeRun: (run: ProjectOptimizationRunItem, action: 'merge' | 'discard', note?: string) => void;
  onChangeQuickFeedback: (val: string) => void;
  onSubmitQuickFeedback: () => void;
  onOpenTask: (taskId: string) => void;
  onOpenConfig?: () => void;
}

export function SelfOptPipelineAndHistory({
  selfOptStatus,
  projectName,
  isResidentProject,
  hostOffline,
  hasActiveOptRun,
  pendingReviewRuns,
  optimizationRuns,
  optRunFilter,
  showAllOptRuns,
  expandedDiffRunId,
  loadingDiffRunId,
  rejectNoteByRunId,
  showHistoryRejectNoteRunId,
  quickFeedback,
  busyScopes,
  optTaskId,
  optTaskStatus,
  formatRunStatus,
  onChangeOptRunFilter,
  onToggleShowAllOptRuns,
  onToggleDiff,
  renderDiffBox,
  onJumpToProposal,
  onSetShowHistoryRejectNoteRunId,
  onChangeRejectNote,
  onDisposeRun,
  onChangeQuickFeedback,
  onSubmitQuickFeedback,
  onOpenTask,
  onOpenConfig,
}: SelfOptPipelineAndHistoryProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const historyRejectInputRef = useRef<HTMLInputElement | null>(null);
  const prevHistoryRejectRunIdRef = useRef<string | null>(null);
  const discardConfirm = useKeyedConfirmArm(3500);
  const forceMergeConfirm = useKeyedConfirmArm(4000);
  const reviewDiff = useContext(OptimizationReviewDiffContext);

  const filteredOptRuns = optimizationRuns.filter((r) => {
    if (optRunFilter === 'ui_ux') {
      return deriveRunModuleTagsFallback(r).includes('ui-ux');
    }
    if (optRunFilter === 'broad_discovery') {
      return r.runKind === 'broad_discovery' || r.auditDimension === 'global-broad-discovery';
    }
    if (optRunFilter === 'gate_failed') {
      return r.status === 'gate_failed';
    }
    return true;
  });

  const visibleOptRuns = showAllOptRuns ? filteredOptRuns : filteredOptRuns.slice(0, 6);
  const anyDisposeBusy = Boolean(busyScopes.disposeRun);
  const activeHistoryRejectBoxVisible = Boolean(
    showHistoryRejectNoteRunId &&
      visibleOptRuns.some(
        (r) => r.status === 'review_ready' && r.id === showHistoryRejectNoteRunId,
      ),
  );

  function restoreHistoryRejectTriggerFocus(closingId: string) {
    window.requestAnimationFrame(() => {
      const triggers = rootRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[data-history-reject-trigger]',
      );
      if (!triggers) return;
      for (const btn of triggers) {
        if (btn.dataset.historyRejectTrigger === closingId) {
          btn.focus();
          break;
        }
      }
    });
  }

  // Capture Escape ONLY when the inline history reject box is actively visible & topmost
  useEffect(() => {
    if (!activeHistoryRejectBoxVisible || !showHistoryRejectNoteRunId) return;
    const closingId = showHistoryRejectNoteRunId;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (anyDisposeBusy) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleChildPopover({ container: rootRef.current })) return;
      if (!isTopmostModalContainer(rootRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      onSetShowHistoryRejectNoteRunId(null);
      restoreHistoryRejectTriggerFocus(closingId);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    activeHistoryRejectBoxVisible,
    showHistoryRejectNoteRunId,
    anyDisposeBusy,
    onSetShowHistoryRejectNoteRunId,
  ]);

  // One-shot auto-focus on history reject input when opening a new reject note box
  useEffect(() => {
    if (!activeHistoryRejectBoxVisible || !showHistoryRejectNoteRunId) {
      prevHistoryRejectRunIdRef.current = null;
      return;
    }
    if (prevHistoryRejectRunIdRef.current === showHistoryRejectNoteRunId) return;
    prevHistoryRejectRunIdRef.current = showHistoryRejectNoteRunId;
    historyRejectInputRef.current?.focus();
  }, [activeHistoryRejectBoxVisible, showHistoryRejectNoteRunId]);

  // Auto-disarm stale confirmation timers when busy, offline, or when armed run leaves visible review_ready runs
  useEffect(() => {
    if (anyDisposeBusy) {
      if (discardConfirm.armedKey !== null) discardConfirm.disarm();
      if (forceMergeConfirm.armedKey !== null) forceMergeConfirm.disarm();
      return;
    }
    const visibleReviewIds = new Set(
      visibleOptRuns.filter((r) => r.status === 'review_ready').map((r) => r.id),
    );
    if (discardConfirm.armedKey !== null) {
      const armedRunId = discardConfirm.armedKey.replace(/^hist:/, '');
      if (!visibleReviewIds.has(armedRunId)) discardConfirm.disarm();
    }
    if (forceMergeConfirm.armedKey !== null) {
      const armedRunId = forceMergeConfirm.armedKey.replace(/^hmerge:/, '');
      const armedRun = visibleOptRuns.find((run) => run.id === armedRunId && run.status === 'review_ready');
      if (hostOffline || !armedRun || getOptimizationMergeBlock(getOptimizationReviewGates(armedRun), reviewDiff?.getBlock(armedRunId))) {
        forceMergeConfirm.disarm();
      }
    }
  }, [
    anyDisposeBusy,
    hostOffline,
    visibleOptRuns,
    discardConfirm.armedKey,
    discardConfirm.disarm,
    forceMergeConfirm.armedKey,
    forceMergeConfirm.disarm,
    reviewDiff,
  ]);

  const sixRoleRun =
    optimizationRuns.find(
      (r) =>
        (r.status === 'running' || r.status === 'verifying') &&
        (r.stages?.length ?? 0) > 0,
    ) ??
    optimizationRuns.find((r) => (r.stages?.length ?? 0) > 0) ??
    null;

  const latestOpt = optimizationRuns[0] ?? null;
  const showConfirmStrip =
    hasActiveOptRun ||
    pendingReviewRuns.length > 0 ||
    latestOpt?.status === 'gate_failed';

  return (
    <div ref={rootRef} className="cc-so-stack">
      {/* Compact 1-line lifecycle progress stepper (hidden when completely idle — H14) */}
      {showConfirmStrip && (() => {
        const stageIdx =
          pendingReviewRuns.length > 0
            ? 3
            : latestOpt?.status === 'verifying'
              ? 2
              : latestOpt?.status === 'running'
                ? 1
                : latestOpt?.status === 'merged_manual' || latestOpt?.status === 'auto_merged'
                  ? 4
                  : 0;
        const stages = [
          { idx: 1, label: '① 隔离沙箱巡检' },
          { idx: 2, label: '② 四重组合门禁' },
          { idx: 3, label: '③ 人工审查 Diff 确认' },
          { idx: 4, label: '④ 合入主分支并回收' },
        ];
        const g4 = (latestOpt?.gateReport?.gate4Verifiers ?? null) as {
          results?: Array<{ command?: string; ok?: boolean; excerpt?: string }>;
        } | null;
        const failedCmd = Array.isArray(g4?.results) ? g4!.results.find((r) => !r.ok) : null;

        return (
          <div className="cc-so-panel cc-so-pipeline-card cc-so-confirm-stepper" data-testid="optimization-confirm-pipeline">
            <div className="cc-so-flex-wrap" style={{ gap: '4px 10px' }}>
              <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--text-2)' }}>
                人工确认闭环流程：
              </span>
              {stages.map((st) => {
                const isCurrent = stageIdx === st.idx;
                const isDone = stageIdx > st.idx;
                return (
                  <span
                    key={st.idx}
                    className={`cc-so-confirm-step${isCurrent ? ' is-current' : isDone ? ' is-done' : ''}`}
                  >
                    {isDone ? `✓ ${st.label}` : st.label}
                  </span>
                );
              })}
              {hasActiveOptRun && <Badge tone="amber">实时同步中…</Badge>}
            </div>
            {pendingReviewRuns.length === 0 && !hasActiveOptRun && latestOpt?.status === 'gate_failed' && (
              <Banner tone="amber">
                <div className="cc-so-stack" style={{ gap: 4 }}>
                  <span>
                    最近一次隔离巡检（{latestOpt.auditDimension}）未进入人工确认：{formatCompactRunHeadline(latestOpt).headline}
                  </span>
                  {failedCmd?.excerpt && (
                    <code className="mono cc-so-code-chip">
                      {failedCmd.command ? `[${failedCmd.command}] ` : ''}
                      {failedCmd.excerpt.slice(0, 260)}
                    </code>
                  )}
                </div>
              </Banner>
            )}
          </div>
        );
      })()}

      {/* 6-Role Multi-Agent Pipeline */}
      {sixRoleRun && (
        <div id="so-six-role-anchor">
          <SixRolePipelinePanel
            run={sixRoleRun}
            projectConfig={selfOptStatus?.projectConfig ?? null}
            onOpenTask={onOpenTask}
            onOpenConfig={onOpenConfig}
          />
        </div>
      )}

      {/* Sandbox Execution History */}
      <div className="cc-so-well cc-so-run-history" data-testid="optimization-runs-history">
        <div className="cc-so-flex-between">
          <div className="cc-so-flex-wrap" style={{ gap: 6 }}>
            <span className="cc-so-section-title" style={{ fontSize: 'var(--fs-body)' }}>
              沙箱运行记录
            </span>
            <span className="cc-so-history-count">
              {optRunFilter === 'all'
                ? `${optimizationRuns.length}`
                : `${filteredOptRuns.length}/${optimizationRuns.length}`}
            </span>
          </div>
          {optimizationRuns.length > 0 && (
            <div className="cc-so-flex-wrap" role="group" aria-label="筛选沙箱执行记录">
              {(
                [
                  { key: 'all', label: '全部' },
                  { key: 'ui_ux', label: '界面/交互' },
                  { key: 'broad_discovery', label: '全仓扫描' },
                  { key: 'gate_failed', label: '门禁拦截' },
                ] as const
              ).map((rf) => (
                <Button
                  key={rf.key}
                  type="button"
                  size="sm"
                  variant={optRunFilter === rf.key ? 'primary' : 'ghost'}
                  aria-pressed={optRunFilter === rf.key}
                  onClick={() => onChangeOptRunFilter(rf.key)}
                >
                  {rf.label}
                </Button>
              ))}
            </div>
          )}
        </div>

        {filteredOptRuns.length === 0 ? (
          <div className="cc-so-flex-between" style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)', padding: '6px 2px' }}>
            <span>
              {optimizationRuns.length === 0
                ? '当前项目暂无隔离沙箱执行记录，点击顶部「启动巡检」即可开始首轮 6 角色隔离审计。'
                : '当前筛选条件下暂无匹配的沙箱记录。'}
            </span>
            {optimizationRuns.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => onChangeOptRunFilter('all')}
              >
                重置筛选
              </Button>
            )}
          </div>
        ) : (
          <div className="cc-so-history-list">
            {visibleOptRuns.map((run) => {
              const badgeMeta = formatOptRunStatus(run.status, run.runKind);
              const modTags = deriveRunModuleTagsFallback(run);
              const epicSlices = deriveRunEpicSliceReceipts(run);
              const touchedFiles = deriveRunTouchedFilesFallback(run);
              const aiSummaryText = deriveRunAiSummaryFallback(run);
              const { headline: historyHeadline, detail: historyDetail } = formatCompactRunHeadline(run);
              const primaryRowTitle =
                historyHeadline || aiSummaryText || run.featureNodeTitle || run.summary;
              const humanDim = formatHumanAuditDimension(run.auditDimension);
              const scopeSubLabel =
                run.featureNodeTitle && run.featureNodeTitle !== primaryRowTitle
                  ? run.featureNodeTitle
                  : humanDim;
              const reviewGates = getOptimizationReviewGates(run);
              const mergeBlock = run.status === 'review_ready'
                ? getOptimizationMergeBlock(reviewGates, reviewDiff?.getBlock(run.id))
                : undefined;
              const canViewDiff =
                run.runKind !== 'broad_discovery' &&
                (run.touchedFilesCount > 0 ||
                  touchedFiles.length > 0 ||
                  Boolean(run.mergedCommitSha) ||
                  run.status === 'review_ready');
              const isDiffOpen = expandedDiffRunId === run.id;
              const pendingApproval = run.pendingToolApproval ?? null;
              const isDisposeBusy = busyScopes.disposeRun === run.id;
              const gate2 = (run.gateReport?.gate2Invariants ?? null) as {
                passed?: boolean;
                violations?: string[];
              } | null;
              const gate4 = (run.gateReport?.gate4Verifiers ?? null) as {
                passed?: boolean;
              } | null;
              const hasRiskWarning =
                reviewGates.some(({ result }) => result === 'failed') ||
                gate4?.passed === false ||
                run.baselineSync?.status === 'diverged';

              return (
                <div
                  key={run.id}
                  data-testid={`opt-run-row-${run.id}`}
                  className="cc-so-panel cc-so-run-history-row"
                  data-pending-approval={Boolean(pendingApproval)}
                >
                  {/* Line 1: Status + Single Human Title (left) | Primary Outcome Stat + Action (right) */}
                  <div className="cc-so-history-main">
                    <div className="cc-so-history-title-group">
                      <Badge tone={badgeMeta.tone}>{badgeMeta.label}</Badge>
                      <span className="cc-so-history-title">{primaryRowTitle}</span>
                    </div>

                    <div className="cc-so-history-actions">
                      {(run.discoveredFindingsCount ?? 0) > 0 ? (
                        <span className="cc-so-history-tally is-live">
                          新入池 +{run.discoveredFindingsCount}
                        </span>
                      ) : (run.resolvedFindingIds?.length ?? 0) > 0 ? (
                        <span className="cc-so-history-tally is-ok">
                          消纳问题池 {run.resolvedFindingIds!.length} 项
                        </span>
                      ) : null}
                      {run.touchedFilesCount > 0 && (
                        <span className="mono cc-so-history-diffstat">
                          {run.touchedFilesCount} 文件{' '}
                          <span style={{ color: 'var(--green)' }}>+{run.additions}</span>/
                          <span style={{ color: 'var(--red)' }}>-{run.deletions}</span>
                        </span>
                      )}
                      {canViewDiff && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-expanded={isDiffOpen}
                          loading={loadingDiffRunId === run.id}
                          loadingLabel="加载 Diff…"
                          onClick={() => onToggleDiff(run.id)}
                        >
                          {isDiffOpen ? '收起变更 Diff' : '查看变更 Diff'}
                        </Button>
                      )}
                      {run.candidateTaskId &&
                        (run.status === 'running' ||
                          run.status === 'verifying' ||
                          run.status === 'review_ready') && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenTask(run.candidateTaskId!)}
                          >
                            查看沙箱
                          </Button>
                        )}
                      {run.status === 'review_ready' && (
                        <span
                          className="cc-so-history-review-actions"
                          data-keep-visible={
                            showHistoryRejectNoteRunId === run.id ||
                            discardConfirm.armedKey === `hist:${run.id}` ||
                            forceMergeConfirm.armedKey === `hmerge:${run.id}`
                              ? 'true'
                              : undefined
                          }
                        >
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => onJumpToProposal(run.id)}
                          >
                            顶部待办审查 ↑
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={
                              hasRiskWarning && forceMergeConfirm.armedKey === `hmerge:${run.id}`
                                ? 'danger'
                                : 'ghost'
                            }
                            data-tip={
                              hostOffline
                                ? '宿主机当前离线，暂不可合入主分支'
                                : mergeBlock ?? (hasRiskWarning && forceMergeConfirm.armedKey === `hmerge:${run.id}`
                                  ? '含门禁告警或分叉，4 秒内再次点击确认合入，按 Esc 取消'
                                  : undefined)
                            }
                            loading={isDisposeBusy}
                            loadingLabel="合入中…"
                            disabled={anyDisposeBusy || hostOffline || Boolean(mergeBlock)}
                            onClick={() => {
                              if (hasRiskWarning) {
                                forceMergeConfirm.trigger(`hmerge:${run.id}`, () =>
                                  onDisposeRun(run, 'merge'),
                                );
                              } else {
                                onDisposeRun(run, 'merge');
                              }
                            }}
                          >
                            {hasRiskWarning && forceMergeConfirm.armedKey === `hmerge:${run.id}`
                              ? '确认强制合入？'
                              : '一键合入主分支'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            data-history-reject-trigger={run.id}
                            aria-expanded={showHistoryRejectNoteRunId === run.id}
                            disabled={anyDisposeBusy}
                            onClick={() =>
                              onSetShowHistoryRejectNoteRunId(
                                showHistoryRejectNoteRunId === run.id ? null : run.id,
                              )
                            }
                          >
                            {showHistoryRejectNoteRunId === run.id ? '收起驳回说明' : '附说明驳回'}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant={
                              discardConfirm.armedKey === `hist:${run.id}` ? 'danger' : 'ghost'
                            }
                            data-tip={
                              discardConfirm.armedKey === `hist:${run.id}`
                                ? '3.5 秒内再次点击确认丢弃，按 Esc 取消'
                                : undefined
                            }
                            loading={isDisposeBusy}
                            loadingLabel="丢弃中…"
                            disabled={anyDisposeBusy}
                            onClick={() =>
                              discardConfirm.trigger(`hist:${run.id}`, () =>
                                onDisposeRun(run, 'discard', rejectNoteByRunId[run.id]),
                              )
                            }
                          >
                            {discardConfirm.armedKey === `hist:${run.id}` ? '确认丢弃？' : '丢弃沙箱'}
                          </Button>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Line 2: Quiet Human Scope / Time / Commit SHA + Single Inline "明细" Disclosure (H19) */}
                  <div className="cc-so-history-sub">
                    <span>
                      {scopeSubLabel} · {formatDateTimeSafe(run.createdAt)}
                      {run.mergedCommitSha ? ` · #${run.mergedCommitSha.slice(0, 7)}` : ''}
                    </span>
                    <details className="cc-so-history-details">
                      <summary>明细</summary>
                      <div className="cc-so-history-details-body">
                        <div className="cc-so-flex-wrap">
                          <code className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                            {run.auditDimension} · {run.harness}/{run.model}
                          </code>
                          <SixRoleMiniBadges stages={run.stages} reworkRound={run.reworkRound} runStatus={run.status} compact />
                          {epicSlices.length >= 2 && (
                            <Badge tone="purple">
                              完整功能卡 {epicSlices.filter((s) => s.status === 'passed').length}/{epicSlices.length} 片
                            </Badge>
                          )}
                          {modTags.map((tag) => {
                            const tm = formatModuleTagMeta(tag);
                            return (
                              <Badge key={tag} tone={tm.tone}>
                                {tm.label}
                              </Badge>
                            );
                          })}
                        </div>

                        {historyDetail && historyDetail !== primaryRowTitle && (
                          <div className="cc-so-wrap" style={{ color: 'var(--text-2)', lineHeight: 1.5 }}>
                            {historyDetail}
                          </div>
                        )}

                        {run.runKind !== 'broad_discovery' && (
                          <div className="cc-so-flex-wrap">
                            <OptimizationGateBadges gates={reviewGates} />
                          </div>
                        )}

                        {Array.isArray(gate2?.violations) && gate2!.violations.length > 0 && (
                          <div className="cc-so-stack" style={{ gap: 4 }}>
                            <span style={{ fontWeight: 500, color: 'var(--signal-alert)' }}>
                              Gate 2 违规明细 ({gate2!.violations.length})
                            </span>
                            {gate2!.violations.map((v, idx) => (
                              <div
                                key={`${run.id}-hg2v-${idx}`}
                                className="cc-so-wrap"
                                style={{
                                  padding: '5px 8px',
                                  borderRadius: 6,
                                  background: 'var(--well)',
                                  color: 'var(--text)',
                                }}
                              >
                                {v}
                              </div>
                            ))}
                          </div>
                        )}

                        {touchedFiles.length > 0 && (
                          <div className="cc-so-flex-wrap">
                            {touchedFiles.slice(0, 8).map((fp) => (
                              <code key={fp} className="mono cc-so-code-chip">
                                {fp}
                              </code>
                            ))}
                            {touchedFiles.length > 8 && (
                              <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                                +{touchedFiles.length - 8} 个文件
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </details>
                  </div>

                  {pendingApproval && (
                    <div className="cc-so-flex-between" style={{ padding: '4px 8px', borderRadius: 6, background: 'var(--well)' }}>
                      <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>
                        ⚡ 等待工具权限审批：{pendingApproval.title}（已在页面顶部「待你处理」置顶）
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => onJumpToProposal(run.id)}
                      >
                        去顶部审批 ↑
                      </Button>
                    </div>
                  )}

                  {run.status === 'review_ready' && showHistoryRejectNoteRunId === run.id && (
                    <div
                      className="cc-so-reject-row"
                      data-escape-trap="true"
                      data-testid={`opt-history-reject-box-${run.id}`}
                    >
                      <input
                        ref={historyRejectInputRef}
                        className="cc-input"
                        aria-label="驳回沙箱运行原因"
                        value={rejectNoteByRunId[run.id] ?? ''}
                        onChange={(e) => onChangeRejectNote(run.id, e.target.value)}
                        placeholder="填写驳回原因（记录至防重复黑名单并反哺记忆，按 Esc 收起）…"
                        onKeyDown={(e) => {
                          if (e.defaultPrevented) return;
                          if (e.nativeEvent.isComposing || e.keyCode === 229) {
                            if (e.key === 'Enter') e.preventDefault();
                            return;
                          }
                          if (e.key === 'Escape') {
                            if (anyDisposeBusy) return;
                            if (hasActiveConfirmArm()) return;
                            if (hasVisibleChildPopover({ container: rootRef.current })) return;
                            if (!isTopmostModalContainer(rootRef.current)) return;
                            e.preventDefault();
                            e.stopPropagation();
                            onSetShowHistoryRejectNoteRunId(null);
                            restoreHistoryRejectTriggerFocus(run.id);
                            return;
                          }
                          const noteText = (rejectNoteByRunId[run.id] ?? '').trim();
                          if (e.key === 'Enter' && !e.shiftKey && !anyDisposeBusy && noteText) {
                            e.preventDefault();
                            onDisposeRun(run, 'discard', noteText);
                          }
                        }}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        loading={isDisposeBusy}
                        loadingLabel="提交中…"
                        disabled={anyDisposeBusy || !(rejectNoteByRunId[run.id] ?? '').trim()}
                        onClick={() => onDisposeRun(run, 'discard', rejectNoteByRunId[run.id])}
                      >
                        提交驳回并丢弃
                      </Button>
                    </div>
                  )}

                  {mergeBlock && (
                    <OptimizationMergeBlocked message={mergeBlock} onRetry={
                      reviewDiff && !isDiffOpen && loadingDiffRunId !== run.id ? () => reviewDiff.retry(run.id) : undefined
                    } />
                  )}

                  {isDiffOpen && renderDiffBox(run.id)}
                </div>
              );
            })}

            {filteredOptRuns.length > 6 && (
              <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 2 }}>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-expanded={showAllOptRuns}
                  onClick={onToggleShowAllOptRuns}
                >
                  {showAllOptRuns
                    ? '收起历史记录'
                    : `展开更多记录（共 ${filteredOptRuns.length} 条）`}
                </Button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Compact Quick Feedback + Collapsible Resident Receipt & Schedule Log */}
      <div className="cc-so-panel">
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!quickFeedback.trim() || busyScopes.feedback) return;
            onSubmitQuickFeedback();
          }}
          className="cc-so-flex-wrap"
          style={{ gap: 8 }}
        >
          <input
            className="cc-input"
            style={{ flex: '1 1 240px', minWidth: 0 }}
            value={quickFeedback}
            onChange={(e) => onChangeQuickFeedback(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) {
                if (e.key === 'Enter') {
                  e.preventDefault();
                }
              }
            }}
            placeholder={
              isResidentProject
                ? '快速反馈问题或体验缺陷，交由管家排查修复…'
                : `附带项目「${projectName}」上下文提报问题…`
            }
            aria-label="快速反馈 CC-AGENT 使用问题"
          />
          <Button
            type="submit"
            size="sm"
            loading={busyScopes.feedback}
            loadingLabel="提报中…"
            disabled={busyScopes.feedback || !quickFeedback.trim()}
          >
            提报修复
          </Button>
        </form>

        {(selfOptStatus?.latestResidentTurn ||
          (selfOptStatus?.recentRuns?.length ?? 0) > 0 ||
          Boolean(selfOptStatus?.recentSignals)) && (
          <details className="cc-so-inline-disclosure" style={{ paddingTop: 4, borderTop: '1px solid var(--line)' }}>
            <summary>
              管家回执与调度日志（累计 {selfOptStatus?.automation?.runCount ?? 0} 轮）
            </summary>
            <div className="cc-so-stack" style={{ marginTop: 8, gap: 8 }}>
              {selfOptStatus?.recentSignals && (
                <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--text-3)' }}>
                  近 72h 信号：错误 {selfOptStatus.recentSignals.errorCount ?? 0} · 失败任务{' '}
                  {selfOptStatus.recentSignals.failedTaskCount ?? 0} · 用户反馈/纠偏{' '}
                  {selfOptStatus.recentSignals.userCorrectionCount ?? 0} · 细节/边界遗漏{' '}
                  {selfOptStatus.recentSignals.boundaryOmissionCount ?? 0}
                </div>
              )}
              {selfOptStatus?.latestResidentTurn && (
                <div className="cc-so-well" style={{ gap: 4 }}>
                  <div className="cc-so-flex-between">
                    <div className="cc-so-flex-wrap">
                      <span style={{ fontSize: 'var(--fs-meta)', fontWeight: 600, color: 'var(--ink)' }}>
                        最近常驻管家巡检与修复回执
                      </span>
                      <Badge
                        tone={
                          optTaskStatus === 'running' ||
                          selfOptStatus.latestResidentTurn.status === 'running'
                            ? 'purple'
                            : selfOptStatus.latestResidentTurn.status === 'failed' ||
                                selfOptStatus.latestResidentTurn.status === 'interrupted'
                              ? 'amber'
                              : 'green'
                        }
                      >
                        {optTaskStatus === 'running' ||
                        selfOptStatus.latestResidentTurn.status === 'running'
                          ? '巡检修复进行中'
                          : selfOptStatus.latestResidentTurn.status === 'failed' ||
                              selfOptStatus.latestResidentTurn.status === 'interrupted'
                            ? '上次会话中断/失败'
                            : '已完成巡检收口'}
                      </Badge>
                      <code className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                        {selfOptStatus.latestResidentTurn.harness}/{selfOptStatus.latestResidentTurn.model}
                      </code>
                      <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                        {formatDateTimeSafe(
                          selfOptStatus.latestResidentTurn.endedAt ||
                            selfOptStatus.latestResidentTurn.startedAt,
                        )}
                      </span>
                    </div>
                    {optTaskId && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => onOpenTask(optTaskId)}
                      >
                        查看完整修复记录 →
                      </Button>
                    )}
                  </div>
                  <div style={{ fontSize: 'var(--fs-meta)', color: 'var(--text)', lineHeight: 1.5 }} className="cc-so-wrap">
                    {selfOptStatus.latestResidentTurn.summaryExcerpt ||
                      '暂无文本摘要，点击右侧进入常驻会话查看完整工具执行轨迹。'}
                  </div>
                </div>
              )}

              {(selfOptStatus?.recentRuns?.length ?? 0) > 0 && (
                <div className="cc-so-stack" style={{ gap: 4 }}>
                  {selfOptStatus!.recentRuns.slice(0, 4).map((run) => (
                    <div
                      key={run.id}
                      className="cc-so-flex-between"
                      style={{
                        padding: '6px 8px',
                        borderRadius: 6,
                        background: 'var(--well)',
                        border: '1px solid var(--hair)',
                        fontSize: 'var(--fs-meta)',
                      }}
                    >
                      <div className="cc-so-flex-wrap">
                        <Badge
                          tone={
                            run.status === 'woken' || run.status === 'dispatched'
                              ? 'green'
                              : run.status === 'failed'
                                ? 'red'
                                : 'default'
                          }
                        >
                          {formatRunStatus(run.status)}
                        </Badge>
                        <span className="cc-so-wrap" style={{ color: 'var(--text)' }}>
                          {run.note || run.id}
                        </span>
                      </div>
                      <span className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                        {formatDateTimeSafe(run.triggeredAt)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    </div>
  );
}
