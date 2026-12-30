import { useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, FileTextIcon } from '../../../components/ui/icons';
import { Badge, Banner, Button } from '../../../components/ui/primitives';
import { hasActiveConfirmArm, useConfirmArm, useKeyedConfirmArm } from '../../../components/ui/ConfirmArm';
import type { ProjectOptimizationRunItem } from '../../../lib/api';
import {
  CHILD_DISMISSIBLE_POPOVER_SELECTOR,
  isTopmostModalContainer,
} from '../../../lib/useModalFocus';
import { SixRoleMiniBadges } from '../FeatureTreePipelinePanels';
import { getOptimizationMergeBlock, getOptimizationReviewGates, OptimizationReviewDiffContext } from './learningHelpers';
import { deriveRunEpicSliceReceipts, formatCompactRunHeadline, type SelfOptBusyScopes } from './types';

const GATE_RESULT_BADGES = {
  missing: { tone: 'default', label: '未执行 / 缺少回执' },
  failed: { tone: 'red', label: '未通过' },
  error: { tone: 'amber', label: '验证异常' },
  passed: { tone: 'green', label: '已通过' },
} as const;

export function OptimizationGateBadges({ gates }: { gates: ReturnType<typeof getOptimizationReviewGates> }) {
  return gates.map(({ key, label, result, receipt }) => {
    const { tone, label: status } = GATE_RESULT_BADGES[result];
    const checks = receipt?.declarativeChecksRun;
    return (
      <Badge key={key} tone={tone}>
        {label} · {status}
        {key === 'gate2Invariants' && typeof checks === 'number' && checks > 0 && ` (${checks} 条学习门禁)`}
      </Badge>
    );
  });
}

export function OptimizationMergeBlocked({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <Banner tone="amber" action={onRetry && (
      <Button type="button" size="sm" onClick={onRetry}>重读 Diff 并刷新状态</Button>
    )}>
      <span className="cc-so-wrap">{message}</span>
    </Banner>
  );
}

function isElementVisible(el: HTMLElement): boolean {
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

const MODAL_BACKDROP_SELECTOR =
  '.v3-modal-backdrop, .v3-secondary-modal-backdrop, .cc-feedback-backdrop';

const ACTION_INBOX_CHILD_POPOVER_SELECTOR = `${CHILD_DISMISSIBLE_POPOVER_SELECTOR}, .cc-so-split-menu`;

function parseComputedZIndex(node: HTMLElement | null): number | null {
  if (!node) return null;
  const parsed = Number.parseInt(window.getComputedStyle(node).zIndex, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function getComputedZIndex(node: HTMLElement): number {
  const backdrop = node.closest<HTMLElement>(MODAL_BACKDROP_SELECTOR);
  const backdropZ = parseComputedZIndex(backdrop);
  if (backdropZ !== null) return backdropZ;
  const selfZ = parseComputedZIndex(node);
  if (selfZ !== null) return selfZ;
  let cur: HTMLElement | null = node.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    if (style.position !== 'static') {
      const parsed = Number.parseInt(style.zIndex, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    cur = cur.parentElement;
  }
  return 0;
}

function isContainerTopmostInteractive(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return false;
  if (!isTopmostModalContainer(el)) return false;
  const ownDialog = el.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
  const ownZ = ownDialog ? getComputedZIndex(ownDialog) : 0;
  const dialogs = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"], .cc-feedback-backdrop',
  );
  for (const dialog of dialogs) {
    if (dialog === ownDialog || dialog === el || dialog.contains(el)) continue;
    if (!isElementVisible(dialog)) continue;
    if (!ownDialog) return false;
    const dialogZ = getComputedZIndex(dialog);
    if (dialogZ > ownZ) return false;
    if (
      dialogZ === ownZ &&
      Boolean(ownDialog.compareDocumentPosition(dialog) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      return false;
    }
  }
  return true;
}

function hasVisibleChildPopover(): boolean {
  if (typeof document === 'undefined') return false;
  const popovers = document.querySelectorAll<HTMLElement>(ACTION_INBOX_CHILD_POPOVER_SELECTOR);
  for (const pop of popovers) {
    if (isElementVisible(pop)) return true;
  }
  return false;
}

export interface SelfOptActionInboxProps {
  pendingApprovalRuns: ProjectOptimizationRunItem[];
  pendingReviewRuns: ProjectOptimizationRunItem[];
  compactReviewSummary?: boolean;
  onExpandReviews?: () => void;
  hostOffline: boolean;
  busyScopes: SelfOptBusyScopes;
  highlightedRunId: string | null;
  expandedDiffRunId: string | null;
  loadingDiffRunId: string | null;
  activeDiffSliceByRunId?: Record<string, string>;
  rejectNoteByRunId: Record<string, string>;
  showRejectNoteRunId: string | null;
  onSetShowRejectNoteRunId: (runId: string | null) => void;
  onChangeRejectNote: (runId: string, value: string) => void;
  onToggleDiff: (runId: string) => void;
  onFocusDiffSlice?: (runId: string, sliceId: string) => void;
  renderDiffBox: (runId: string) => ReactNode;
  onSandboxToolApproval: (approvalId: string, decision: 'allow_once' | 'deny', runId: string) => void;
  onDisposeRun: (run: ProjectOptimizationRunItem, action: 'merge' | 'discard', note?: string) => void;
  onBatchDiscardPendingReviews?: () => Promise<void>;
  onOpenTask: (taskId: string) => void;
}

export function SelfOptActionInbox({
  pendingApprovalRuns,
  pendingReviewRuns,
  compactReviewSummary = false,
  onExpandReviews,
  hostOffline,
  busyScopes,
  highlightedRunId,
  expandedDiffRunId,
  loadingDiffRunId,
  activeDiffSliceByRunId,
  rejectNoteByRunId,
  showRejectNoteRunId,
  onSetShowRejectNoteRunId,
  onChangeRejectNote,
  onToggleDiff,
  onFocusDiffSlice,
  renderDiffBox,
  onSandboxToolApproval,
  onDisposeRun,
  onBatchDiscardPendingReviews,
  onOpenTask,
}: SelfOptActionInboxProps) {
  const reviewId = useId();
  const [openReviewRunId, setOpenReviewRunId] = useState<string | null>(null);
  const [focusedReviewRunId, setFocusedReviewRunId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const rejectInputRef = useRef<HTMLInputElement | null>(null);
  const prevRejectRunIdRef = useRef<string | null>(null);
  const batchDiscardInFlightRef = useRef(false);
  const discardConfirm = useKeyedConfirmArm(3500);
  const forceMergeConfirm = useKeyedConfirmArm(4000);
  const batchDiscardConfirm = useConfirmArm(4000);

  const anyDisposeBusy = Boolean(busyScopes.disposeRun);
  const reviewDiff = useContext(OptimizationReviewDiffContext);
  const activeRejectBoxVisible =
    !compactReviewSummary &&
    Boolean(showRejectNoteRunId && pendingReviewRuns.some((r) => r.id === showRejectNoteRunId));

  useEffect(() => {
    if (highlightedRunId) setOpenReviewRunId(highlightedRunId);
  }, [highlightedRunId]);

  function restoreRejectTriggerFocus(closingId: string) {
    window.requestAnimationFrame(() => {
      const triggers = rootRef.current?.querySelectorAll<HTMLButtonElement>('button[data-reject-trigger]');
      if (!triggers) return;
      for (const btn of triggers) {
        if (btn.dataset.rejectTrigger === closingId) {
          btn.focus();
          break;
        }
      }
    });
  }

  // Capture Escape ONLY when the inline reject note box is actively visible & topmost
  useEffect(() => {
    if (!activeRejectBoxVisible || !showRejectNoteRunId) return;
    const closingId = showRejectNoteRunId;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (anyDisposeBusy) return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleChildPopover()) return;
      if (!isContainerTopmostInteractive(rootRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      onSetShowRejectNoteRunId(null);
      restoreRejectTriggerFocus(closingId);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeRejectBoxVisible, showRejectNoteRunId, anyDisposeBusy, onSetShowRejectNoteRunId]);

  // One-shot auto-focus on reject input when opening a new reject note box (never steal focus on re-render)
  useEffect(() => {
    if (!activeRejectBoxVisible || !showRejectNoteRunId) {
      prevRejectRunIdRef.current = null;
      return;
    }
    if (prevRejectRunIdRef.current === showRejectNoteRunId) return;
    prevRejectRunIdRef.current = showRejectNoteRunId;
    rejectInputRef.current?.focus();
  }, [activeRejectBoxVisible, showRejectNoteRunId]);

  // Disarm stale confirmation timers when switching to compact strip, busy disposing, going offline, or when run leaves queue
  useEffect(() => {
    if (compactReviewSummary || anyDisposeBusy) {
      if (discardConfirm.armedKey !== null) discardConfirm.disarm();
      if (forceMergeConfirm.armedKey !== null) forceMergeConfirm.disarm();
      if (batchDiscardConfirm.armed) batchDiscardConfirm.disarm();
      return;
    }
    if (pendingReviewRuns.length < 2 && batchDiscardConfirm.armed) {
      batchDiscardConfirm.disarm();
    }
    const runIds = new Set(pendingReviewRuns.map((r) => r.id));
    if (discardConfirm.armedKey !== null) {
      const armedRunId = discardConfirm.armedKey.replace(/^queue:/, '');
      if (!runIds.has(armedRunId)) discardConfirm.disarm();
    }
    if (forceMergeConfirm.armedKey !== null) {
      const armedRunId = forceMergeConfirm.armedKey.replace(/^merge:/, '');
      const armedRun = pendingReviewRuns.find((run) => run.id === armedRunId);
      if (hostOffline || !armedRun || getOptimizationMergeBlock(getOptimizationReviewGates(armedRun), reviewDiff?.getBlock(armedRunId))) {
        forceMergeConfirm.disarm();
      }
    }
  }, [
    compactReviewSummary,
    anyDisposeBusy,
    hostOffline,
    pendingReviewRuns,
    discardConfirm.armedKey,
    discardConfirm.disarm,
    forceMergeConfirm.armedKey,
    forceMergeConfirm.disarm,
    reviewDiff,
    batchDiscardConfirm.armed,
    batchDiscardConfirm.disarm,
  ]);

  const totalActionCount = pendingApprovalRuns.length + pendingReviewRuns.length;
  if (totalActionCount === 0) return null;

  return (
    <div ref={rootRef} className="cc-so-inbox" data-testid="optimization-action-inbox">
      {/* Priority 1: Elevated Blocking Sandbox Tool Approvals */}
      {pendingApprovalRuns.map((run) => {
        const pendingApproval = run.pendingToolApproval!;
        const busyAllow = busyScopes.toolApproval === `${run.id}:allow_once`;
        const busyDeny = busyScopes.toolApproval === `${run.id}:deny`;
        const anyToolBusy = Boolean(busyScopes.toolApproval);
        return (
          <div
            key={`appr-${run.id}`}
            className="cc-so-approval-card"
            data-testid="sandbox-pending-approval-banner"
          >
            <div className="cc-so-stack" style={{ gap: 4, flex: '1 1 240px', minWidth: 0 }}>
              <div className="cc-so-flex-wrap">
                <Badge tone="amber">阻塞待审批</Badge>
                <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>
                  沙箱等待工具权限审批：{pendingApproval.title}
                </strong>
                {run.featureNodeTitle && <Badge tone="blue">{run.featureNodeTitle}</Badge>}
              </div>
              {pendingApproval.commandText && (
                <code className="mono cc-so-code-chip">
                  {pendingApproval.commandText.slice(0, 220)}
                </code>
              )}
            </div>
            <div className="cc-so-flex-wrap">
              {run.candidateTaskId && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => onOpenTask(run.candidateTaskId!)}
                >
                  查看沙箱
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="primary"
                loading={busyAllow}
                loadingLabel="批准中…"
                disabled={anyToolBusy}
                onClick={() =>
                  onSandboxToolApproval(pendingApproval.approvalId, 'allow_once', run.id)
                }
              >
                批准本次执行
              </Button>
              <Button
                type="button"
                size="sm"
                variant="danger"
                loading={busyDeny}
                loadingLabel="拒绝中…"
                disabled={anyToolBusy}
                onClick={() =>
                  onSandboxToolApproval(pendingApproval.approvalId, 'deny', run.id)
                }
              >
                拒绝
              </Button>
            </div>
          </div>
        );
      })}

      {/* Priority 2: Pending Human Review Merge Proposals (full cards in overview, compact 1-line strip in secondary sub-views) */}
      {pendingReviewRuns.length > 0 && compactReviewSummary && (
        <div
          className="cc-so-compact-review-strip"
          data-testid="optimization-review-compact-strip"
        >
          <div className="cc-so-flex-wrap">
            <Badge tone="purple">待确认合入 {pendingReviewRuns.length}</Badge>
            <span className="cc-sr-only">
              有 {pendingReviewRuns.length} 项自优化提案已通过门禁，等待审查 Diff 后合入或驳回
            </span>
          </div>
          {onExpandReviews && (
            <Button type="button" size="sm" variant="ghost" onClick={onExpandReviews}>
              去审查合入 →
            </Button>
          )}
        </div>
      )}

      {pendingReviewRuns.length > 0 && !compactReviewSummary && (
        <div className="cc-so-stack" data-testid="optimization-review-queue">
          <div className="cc-so-inbox-head">
            <div className="cc-so-flex-wrap">
              <strong className="cc-so-review-queue-title">
                待人工确认的自优化合入提案 ({pendingReviewRuns.length})
              </strong>
              <Badge tone="purple">门禁已通过 · 等待确认</Badge>
            </div>
            <div className="cc-so-flex-wrap">
              <span className="cc-sr-only">
                审查代码 Diff 与四重门禁后确认合入或驳回（与顶部全局审批中心实时同步）
              </span>
              {onBatchDiscardPendingReviews && pendingReviewRuns.length >= 2 && (
                <Button
                  type="button"
                  size="sm"
                  variant={batchDiscardConfirm.armed ? 'danger' : 'ghost'}
                  data-testid="batch-discard-pending-reviews-btn"
                  data-tip={
                    batchDiscardConfirm.armed
                      ? '4 秒内再次点击确认清空全部待确认提案并回收沙箱（关联问题自动释放回待修池），按 Esc 取消'
                      : '一键清空历史积压的待确认提案并回收隔离沙箱，不会污染黑名单或忽略关联问题'
                  }
                  loading={busyScopes.disposeRun === 'batch-discard'}
                  loadingLabel="清空中…"
                  disabled={anyDisposeBusy}
                  onClick={() =>
                    batchDiscardConfirm.trigger(() => {
                      if (batchDiscardInFlightRef.current) return;
                      batchDiscardInFlightRef.current = true;
                      Promise.resolve(onBatchDiscardPendingReviews()).finally(() => {
                        batchDiscardInFlightRef.current = false;
                      });
                    })
                  }
                >
                  {batchDiscardConfirm.armed
                    ? `确认清空全部 ${pendingReviewRuns.length} 项提案？`
                    : `一键清空待确认提案 (${pendingReviewRuns.length})`}
                </Button>
              )}
            </div>
          </div>

          {pendingReviewRuns.map((run) => {
            const report = run.gateReport || {};
            const gate1 = (report.gate1Diff ?? null) as {
              passed?: boolean;
              touchedFiles?: string[];
            } | null;
            const gate2 = (report.gate2Invariants ?? null) as {
              passed?: boolean;
              violations?: string[];
              declarativeChecksRun?: number;
            } | null;
            const reviewGates = getOptimizationReviewGates(run);
            const mergeBlock = getOptimizationMergeBlock(reviewGates, reviewDiff?.getBlock(run.id));
            const gate4 = (report.gate4Verifiers ?? null) as {
              passed?: boolean;
              reason?: string | null;
              results?: Array<{ command?: string; ok?: boolean; exitCode?: number }>;
            } | null;
            const aiSummary =
              typeof report.aiSummary === 'string' && report.aiSummary.trim()
                ? report.aiSummary.trim()
                : null;
            const lastMergeError = (report.lastMergeError ?? null) as { message?: string } | null;
            const touchedFiles = Array.isArray(gate1?.touchedFiles)
              ? gate1!.touchedFiles.filter((f): f is string => typeof f === 'string')
              : [];
            const isDiffOpen = expandedDiffRunId === run.id;
            const isRejectNoteOpen = showRejectNoteRunId === run.id;
            const isDisposeBusy = busyScopes.disposeRun === run.id;
            const isReviewOpen = openReviewRunId === run.id || isDiffOpen || isRejectNoteOpen || isDisposeBusy;
            const reviewBodyId = `${reviewId}-${run.id}`;
            const reviewToggleId = `${reviewBodyId}-toggle`;
            const rejectNoteVal = rejectNoteByRunId[run.id] ?? '';
            const hasRiskWarning =
              reviewGates.some(({ result }) => result === 'failed') ||
              gate4?.passed === false ||
              run.baselineSync?.status === 'diverged';
            const epicSlices = deriveRunEpicSliceReceipts(run);
            const isEpicCard = epicSlices.length >= 2;
            const passedEpicCount = epicSlices.filter((s) => s.status === 'passed').length;
            const isEpicPartialHold = Boolean(report.epicPartialHold);
            const activeSliceFilter = activeDiffSliceByRunId?.[run.id] || 'all';
            const { headline: reviewHeadline } = formatCompactRunHeadline(run);
            const mergeDisabled = anyDisposeBusy || hostOffline || Boolean(mergeBlock);
            const mergeDisabledTip = hostOffline
              ? '宿主机当前离线，暂不可合入主分支（上线后可操作）'
              : mergeBlock ?? (hasRiskWarning && forceMergeConfirm.armedKey === `merge:${run.id}`
                ? '检测到门禁告警或分支分叉，4 秒内再次点击确认强制合入，按 Esc 取消'
                : undefined);

            function closeReview() {
              setOpenReviewRunId(null);
              if (isDiffOpen) onToggleDiff(run.id);
              if (isRejectNoteOpen) onSetShowRejectNoteRunId(null);
              if (discardConfirm.armedKey === `queue:${run.id}`) discardConfirm.disarm();
              if (forceMergeConfirm.armedKey === `merge:${run.id}`) forceMergeConfirm.disarm();
            }

            return (
              <div
                key={run.id}
                id={`so-proposal-${run.id}`}
                data-testid={`opt-proposal-card-${run.id}`}
                className={`cc-so-proposal-card${highlightedRunId === run.id ? ' is-highlighted' : ''}`}
                data-escape-trap={isReviewOpen && focusedReviewRunId === run.id ? 'true' : undefined}
                onFocus={() => setFocusedReviewRunId(run.id)}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setFocusedReviewRunId(null);
                }}
                onKeyDown={(event) => {
                  if (event.defaultPrevented || event.key !== 'Escape' || event.nativeEvent.isComposing ||
                      event.keyCode === 229 || !isReviewOpen || anyDisposeBusy ||
                      hasActiveConfirmArm() || hasVisibleChildPopover()) return;
                  event.preventDefault();
                  event.stopPropagation();
                  closeReview();
                  document.getElementById(reviewToggleId)?.focus();
                }}
              >
                <div className="cc-so-review-head">
                  <FileTextIcon size={16} className="cc-so-review-glyph" aria-hidden="true" />
                  <div>
                    <strong>{reviewHeadline}</strong>
                    <span>{run.touchedFilesCount} 个文件 · <span className="cc-so-review-tally">+{run.additions} / -{run.deletions}</span></span>
                  </div>
                  <Button
                    id={reviewToggleId}
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-expanded={isReviewOpen}
                    aria-controls={reviewBodyId}
                    disabled={isReviewOpen && anyDisposeBusy}
                    onClick={() => isReviewOpen ? closeReview() : setOpenReviewRunId(run.id)}
                  >
                    {isReviewOpen ? '收起验收' : '查看验收'} <ChevronDownIcon size={14} />
                  </Button>
                </div>
                <div id={reviewBodyId} className="cc-so-review-content" hidden={!isReviewOpen}>
                  <div className="cc-so-flex-between">
                    <div className="cc-so-flex-wrap">
                      <Badge tone={isEpicPartialHold ? 'amber' : 'purple'}>
                        {isEpicCard
                          ? isEpicPartialHold
                            ? `完整验收卡 · 部分遇阻 (${passedEpicCount}/${epicSlices.length})`
                            : `完整功能验收卡 (${passedEpicCount}/${epicSlices.length} 子功能)`
                          : '待确认合入'}
                      </Badge>
                      <code className="mono" style={{ fontSize: 'var(--fs-num)', color: 'var(--ink)', fontWeight: 600 }}>
                        {run.branchName || run.id}
                      </code>
                      {run.featureNodeTitle && <Badge tone="blue">{run.featureNodeTitle}</Badge>}
                      <Badge tone="default">{run.auditDimension}</Badge>
                      <code className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                        {run.harness}/{run.model}
                      </code>
                    </div>
                    <span className="mono" style={{ fontSize: 'var(--fs-num)', color: 'var(--dim)', flexShrink: 0 }}>
                      {run.touchedFilesCount} 文件 ·{' '}
                      <span style={{ color: 'var(--green)' }}>+{run.additions}</span> /{' '}
                      <span style={{ color: 'var(--red)' }}>-{run.deletions}</span>
                    </span>
                  </div>

                  <SixRoleMiniBadges stages={run.stages} reworkRound={run.reworkRound} runStatus={run.status} />

                  <div className="cc-so-wrap">
                    {aiSummary || run.summary}
                  </div>

                  {/* First-Screen Sub-Feature Completeness Checklist for Multi-Slice Complete Acceptance Cards */}
                  {isEpicCard && (
                    <div
                      data-testid={`epic-completeness-checklist-${run.id}`}
                      style={{
                        display: 'grid',
                        gap: 6,
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--well)',
                        border: '1px solid var(--hair)',
                        minWidth: 0,
                      }}
                    >
                      <div className="cc-so-flex-between">
                        <span style={{ fontSize: 'var(--fs-num)', fontWeight: 600, color: 'var(--ink)' }}>
                          子功能纵深完备度核对清单（已完成 {passedEpicCount}/{epicSlices.length} 个子功能主业务闭环）
                        </span>
                        {isDiffOpen && activeSliceFilter !== 'all' && onFocusDiffSlice && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => onFocusDiffSlice(run.id, 'all')}
                          >
                            显示全部文件 Diff
                          </Button>
                        )}
                      </div>
                      <div className="cc-so-stack" style={{ gap: 6 }}>
                        {epicSlices.map((sl) => {
                          const isSliceFocused = isDiffOpen && activeSliceFilter === sl.sliceId;
                          const sliceFiles =
                            sl.touchedFiles && sl.touchedFiles.length > 0
                              ? sl.touchedFiles
                              : sl.allowedFiles;
                          const statusTone =
                            sl.status === 'passed'
                              ? 'green'
                              : sl.status === 'blocked'
                                ? 'amber'
                                : 'default';
                          const statusLabel =
                            sl.status === 'passed'
                              ? '✓ 闭环已验'
                              : sl.status === 'blocked'
                                ? '⚠ 遇阻待检视'
                                : '待执行';
                          return (
                            <div
                              key={sl.sliceId}
                              data-testid={`epic-slice-card-${run.id}-${sl.sliceId}`}
                              className={`cc-so-epic-slice-card${isSliceFocused ? ' is-focused' : ''}${
                                sl.status === 'blocked' ? ' is-blocked' : ''
                              }`}
                            >
                              <div className="cc-so-flex-between">
                                <div className="cc-so-flex-wrap">
                                  <Badge tone={statusTone}>{statusLabel}</Badge>
                                  <code className="mono" style={{ fontSize: 'var(--fs-num)', fontWeight: 600, color: 'var(--ink)' }}>
                                    {sl.sliceId}
                                  </code>
                                  <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }} className="cc-so-wrap">
                                    {sl.title}
                                  </strong>
                                  {(sl.reworkRoundsUsed ?? 0) > 0 && (
                                    <Badge tone="default">返工收敛 {sl.reworkRoundsUsed} 轮</Badge>
                                  )}
                                </div>
                                <div className="cc-so-flex-wrap">
                                  <span className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
                                    {sliceFiles.length} 文件 ·{' '}
                                    <span style={{ color: 'var(--green)' }}>+{sl.additions}</span>/
                                    <span style={{ color: 'var(--red)' }}>-{sl.deletions}</span>
                                  </span>
                                  {onFocusDiffSlice && (
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant={isSliceFocused ? 'primary' : 'ghost'}
                                      aria-pressed={isSliceFocused}
                                      onClick={() =>
                                        onFocusDiffSlice(
                                          run.id,
                                          isSliceFocused ? 'all' : sl.sliceId,
                                        )
                                      }
                                    >
                                      {isSliceFocused ? '查看中 · 切回全部' : '按此子功能看 Diff'}
                                    </Button>
                                  )}
                                </div>
                              </div>
                              {sl.coreLoopChecklist.length > 0 && (
                                <div className="cc-so-stack" style={{ gap: 2, paddingLeft: 2 }}>
                                  {sl.coreLoopChecklist.map((item, cIdx) => (
                                    <div
                                      key={cIdx}
                                      className="cc-so-wrap"
                                      style={{ fontSize: 'var(--fs-num)', color: 'var(--text)', lineHeight: 1.4 }}
                                    >
                                      <span
                                        style={{
                                          color:
                                            sl.status === 'passed' && sl.coreLoopCompleteOk !== false
                                              ? 'var(--green)'
                                              : 'var(--quiet)',
                                          marginRight: 5,
                                        }}
                                      >
                                        {sl.status === 'passed' && sl.coreLoopCompleteOk !== false ? '✓' : '•'}
                                      </span>
                                      {item}
                                    </div>
                                  ))}
                                </div>
                              )}
                              {sl.status === 'blocked' && sl.blockedReason && (
                                <div
                                  className="cc-so-wrap"
                                  style={{ fontSize: 'var(--fs-num)', color: 'var(--amber, var(--red))' }}
                                >
                                  遇阻说明：{sl.blockedReason}
                                </div>
                              )}
                              {sliceFiles.length > 0 && (
                                <div className="cc-so-flex-wrap">
                                  {sliceFiles.slice(0, 5).map((fp) => (
                                    <code key={fp} className="mono cc-so-code-chip">
                                      {fp}
                                    </code>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {lastMergeError?.message && (
                    <Banner tone="amber">
                      上次合入遇阻（沙箱已安全保留）：{lastMergeError.message}
                    </Banner>
                  )}

                  <div className="cc-so-flex-wrap">
                    <OptimizationGateBadges gates={reviewGates} />
                    <Badge
                      tone={
                        gate4?.passed
                          ? 'green'
                          : gate4?.reason === 'no_verify_commands_configured'
                            ? 'amber'
                            : 'red'
                      }
                    >
                      {gate4?.passed
                        ? '✓ Gate 4 可执行验证全绿'
                        : gate4?.reason === 'no_verify_commands_configured'
                          ? '! Gate 4 未配置验证命令'
                          : '✗ Gate 4 验证未通过'}
                    </Badge>
                    {Array.isArray(gate4?.results) &&
                      gate4!.results.map((vr, idx) => (
                        <code
                          key={`${run.id}-vr-${idx}`}
                          className="mono cc-so-code-chip"
                          style={{ color: vr.ok ? 'var(--green)' : 'var(--red)' }}
                        >
                          {vr.ok ? '✓' : '✗'} {vr.command}
                        </code>
                      ))}
                  </div>

                  {mergeBlock && (
                    <OptimizationMergeBlocked message={mergeBlock} onRetry={
                      reviewDiff && !isDiffOpen && loadingDiffRunId !== run.id ? () => reviewDiff.retry(run.id) : undefined
                    } />
                  )}

                  {Array.isArray(gate2?.violations) && gate2!.violations.length > 0 && (
                    <details style={{ fontSize: 'var(--fs-num)', color: 'var(--red)' }}>
                      <summary style={{ cursor: 'pointer', fontWeight: 500 }}>
                        查看 Gate 2 违规明细 ({gate2!.violations.length})
                      </summary>
                      <div className="cc-so-stack" style={{ gap: 4, marginTop: 6 }}>
                        {gate2!.violations.map((v, idx) => (
                          <div
                            key={`${run.id}-g2v-${idx}`}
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
                    </details>
                  )}

                  {touchedFiles.length > 0 && (
                    <div className="cc-so-flex-wrap">
                      <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>变更文件：</span>
                      {touchedFiles.slice(0, 10).map((fp) => (
                        <code key={fp} className="mono cc-so-code-chip">
                          {fp}
                        </code>
                      ))}
                      {touchedFiles.length > 10 && (
                        <span style={{ fontSize: 'var(--fs-meta)', color: 'var(--quiet)' }}>
                          +{touchedFiles.length - 10} 个文件
                        </span>
                      )}
                    </div>
                  )}

                  <div className="cc-so-flex-between" style={{ paddingTop: 4 }}>
                    <div className="cc-so-flex-wrap">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-expanded={isDiffOpen}
                        loading={loadingDiffRunId === run.id}
                        loadingLabel="加载 Diff…"
                        onClick={() => onToggleDiff(run.id)}
                      >
                        {isDiffOpen ? '收起代码变更 Diff' : '查看代码变更 Diff'}
                      </Button>
                      {run.candidateTaskId && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => onOpenTask(run.candidateTaskId!)}
                        >
                          查看沙箱会话轨迹 →
                        </Button>
                      )}
                    </div>
                    <div className="cc-so-flex-wrap cc-so-proposal-actions">
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        data-reject-trigger={run.id}
                        aria-expanded={isRejectNoteOpen}
                        disabled={anyDisposeBusy}
                        onClick={() =>
                          onSetShowRejectNoteRunId(isRejectNoteOpen ? null : run.id)
                        }
                      >
                        {isRejectNoteOpen ? '收起驳回说明' : '附说明驳回'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        data-tip={
                          discardConfirm.armedKey === `queue:${run.id}`
                            ? '3.5 秒内再次点击确认丢弃，按 Esc 取消'
                            : undefined
                        }
                        loading={isDisposeBusy && busyScopes.disposeRun === run.id}
                        loadingLabel="处理中…"
                        disabled={anyDisposeBusy}
                        onClick={() =>
                          discardConfirm.trigger(`queue:${run.id}`, () =>
                            onDisposeRun(run, 'discard', rejectNoteVal),
                          )
                        }
                      >
                        {discardConfirm.armedKey === `queue:${run.id}`
                          ? '确认驳回丢弃？'
                          : '驳回并丢弃沙箱'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant={
                          hasRiskWarning && forceMergeConfirm.armedKey === `merge:${run.id}`
                            ? 'danger'
                            : 'primary'
                        }
                        data-tip={mergeDisabledTip}
                        loading={isDisposeBusy}
                        loadingLabel="合入中…"
                        disabled={mergeDisabled}
                        onClick={() => {
                          if (hasRiskWarning) {
                            forceMergeConfirm.trigger(`merge:${run.id}`, () =>
                              onDisposeRun(run, 'merge'),
                            );
                          } else {
                            onDisposeRun(run, 'merge');
                          }
                        }}
                      >
                        {hasRiskWarning
                          ? forceMergeConfirm.armedKey === `merge:${run.id}`
                            ? '确认强制合入？'
                            : '含告警 · 仍批准合入'
                          : '批准并合入主分支'}
                      </Button>
                    </div>
                  </div>

                  {isRejectNoteOpen && (
                    <div
                      className="cc-so-reject-row"
                      data-escape-trap="true"
                      data-testid={`opt-reject-box-${run.id}`}
                    >
                      <input
                        ref={rejectInputRef}
                        className="cc-input"
                        aria-label="驳回优化提案原因"
                        value={rejectNoteVal}
                        onChange={(e) => onChangeRejectNote(run.id, e.target.value)}
                        placeholder="填写驳回原因（将记录到防重复黑名单并反哺自进化记忆，按 Esc 收起）…"
                        onKeyDown={(e) => {
                          if (e.defaultPrevented) return;
                          if (e.nativeEvent.isComposing || e.keyCode === 229) {
                            if (e.key === 'Enter') e.preventDefault();
                            return;
                          }
                          if (e.key === 'Escape') {
                            if (anyDisposeBusy) return;
                            if (hasActiveConfirmArm()) return;
                            if (hasVisibleChildPopover()) return;
                            if (!isContainerTopmostInteractive(rootRef.current)) return;
                            e.preventDefault();
                            e.stopPropagation();
                            onSetShowRejectNoteRunId(null);
                            restoreRejectTriggerFocus(run.id);
                            return;
                          }
                          if (e.key === 'Enter' && !e.shiftKey && !anyDisposeBusy && rejectNoteVal.trim()) {
                            e.preventDefault();
                            onDisposeRun(run, 'discard', rejectNoteVal);
                          }
                        }}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="danger"
                        loading={isDisposeBusy}
                        loadingLabel="提交中…"
                        disabled={anyDisposeBusy || !rejectNoteVal.trim()}
                        onClick={() => onDisposeRun(run, 'discard', rejectNoteVal)}
                      >
                        提交驳回并丢弃
                      </Button>
                    </div>
                  )}

                  {isDiffOpen && renderDiffBox(run.id)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
