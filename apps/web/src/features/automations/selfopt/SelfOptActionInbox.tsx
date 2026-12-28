import { useEffect, type ReactNode } from 'react';
import { Badge, Banner, Button } from '../../../components/ui/primitives';
import { useKeyedConfirmArm } from '../../../components/ui/ConfirmArm';
import type { ProjectOptimizationRunItem } from '../../../lib/api';
import { SixRoleMiniBadges } from '../FeatureTreePipelinePanels';
import { deriveRunEpicSliceReceipts, type SelfOptBusyScopes } from './types';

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
  onOpenTask,
}: SelfOptActionInboxProps) {
  const discardConfirm = useKeyedConfirmArm(3500);
  const forceMergeConfirm = useKeyedConfirmArm(4000);

  // Capture Escape whenever inline reject note box is open — even if focus moved outside the input!
  useEffect(() => {
    if (!showRejectNoteRunId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onSetShowRejectNoteRunId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [showRejectNoteRunId, onSetShowRejectNoteRunId]);

  const totalActionCount = pendingApprovalRuns.length + pendingReviewRuns.length;
  if (totalActionCount === 0) return null;

  return (
    <div className="cc-so-inbox" data-testid="optimization-action-inbox">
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
                <strong style={{ fontSize: 12.5, color: 'var(--ink)' }}>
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
          className="cc-so-flex-between"
          data-testid="optimization-review-compact-strip"
          style={{
            padding: '6px 10px',
            borderRadius: 8,
            background: 'var(--panel)',
            border: '1px solid var(--accent)',
          }}
        >
          <div className="cc-so-flex-wrap">
            <Badge tone="purple">待确认合入 {pendingReviewRuns.length}</Badge>
            <span style={{ fontSize: 12, color: 'var(--ink)' }}>
              有 {pendingReviewRuns.length} 项自优化提案已通过门禁，等待审查 Diff 后合入或驳回
            </span>
          </div>
          {onExpandReviews && (
            <Button type="button" size="sm" variant="primary" onClick={onExpandReviews}>
              去审查合入 →
            </Button>
          )}
        </div>
      )}

      {pendingReviewRuns.length > 0 && !compactReviewSummary && (
        <div className="cc-so-stack" data-testid="optimization-review-queue">
          <div className="cc-so-inbox-head">
            <div className="cc-so-flex-wrap">
              <strong style={{ fontSize: 13.5, color: 'var(--ink)' }}>
                待人工确认的自优化合入提案 ({pendingReviewRuns.length})
              </strong>
              <Badge tone="purple">门禁已通过 · 等待确认</Badge>
            </div>
            <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
              审查代码 Diff 与四重门禁后确认合入或驳回（与顶部全局审批中心实时同步）
            </span>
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
            const gate3 = (report.gate3Budget ?? null) as { passed?: boolean } | null;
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
            const rejectNoteVal = rejectNoteByRunId[run.id] ?? '';
            const isDisposeBusy = busyScopes.disposeRun === run.id;
            const anyDisposeBusy = Boolean(busyScopes.disposeRun);
            const hasRiskWarning =
              gate2?.passed === false ||
              gate4?.passed === false ||
              run.baselineSync?.status === 'diverged';
            const epicSlices = deriveRunEpicSliceReceipts(run);
            const isEpicCard = epicSlices.length >= 2;
            const passedEpicCount = epicSlices.filter((s) => s.status === 'passed').length;
            const isEpicPartialHold = Boolean(report.epicPartialHold);
            const activeSliceFilter = activeDiffSliceByRunId?.[run.id] || 'all';
            const mergeDisabled = anyDisposeBusy || hostOffline;
            const mergeDisabledTip = hostOffline
              ? '宿主机当前离线，暂不可合入主分支（上线后可操作）'
              : hasRiskWarning && forceMergeConfirm.armedKey === `merge:${run.id}`
                ? '检测到门禁告警或分支分叉，4 秒内再次点击确认强制合入，按 Esc 取消'
                : undefined;

            return (
              <div
                key={run.id}
                id={`so-proposal-${run.id}`}
                data-testid={`opt-proposal-card-${run.id}`}
                className={`cc-so-proposal-card${highlightedRunId === run.id ? ' is-highlighted' : ''}`}
              >
                <div className="cc-so-flex-between">
                  <div className="cc-so-flex-wrap">
                    <Badge tone={isEpicPartialHold ? 'amber' : 'purple'}>
                      {isEpicCard
                        ? isEpicPartialHold
                          ? `完整验收卡 · 部分遇阻 (${passedEpicCount}/${epicSlices.length})`
                          : `完整功能验收卡 (${passedEpicCount}/${epicSlices.length} 子功能)`
                        : '待确认合入'}
                    </Badge>
                    <code className="mono" style={{ fontSize: 11.5, color: 'var(--ink)', fontWeight: 600 }}>
                      {run.branchName || run.id}
                    </code>
                    {run.featureNodeTitle && <Badge tone="blue">{run.featureNodeTitle}</Badge>}
                    <Badge tone="default">{run.auditDimension}</Badge>
                    <code className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                      {run.harness}/{run.model}
                    </code>
                  </div>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--dim)', flexShrink: 0 }}>
                    {run.touchedFilesCount} 文件 ·{' '}
                    <span style={{ color: 'var(--green)' }}>+{run.additions}</span> /{' '}
                    <span style={{ color: 'var(--red)' }}>-{run.deletions}</span>
                  </span>
                </div>

                <SixRoleMiniBadges stages={run.stages} reworkRound={run.reworkRound} runStatus={run.status} />

                <div style={{ fontSize: 12.5, color: 'var(--text)', lineHeight: 1.55 }} className="cc-so-wrap">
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
                      <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink)' }}>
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
                            style={{
                              display: 'grid',
                              gap: 4,
                              padding: '7px 9px',
                              borderRadius: 6,
                              background: 'var(--panel)',
                              border: isSliceFocused
                                ? '1px solid var(--accent)'
                                : '1px solid var(--hair)',
                              minWidth: 0,
                            }}
                          >
                            <div className="cc-so-flex-between">
                              <div className="cc-so-flex-wrap">
                                <Badge tone={statusTone}>{statusLabel}</Badge>
                                <code className="mono" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--ink)' }}>
                                  {sl.sliceId}
                                </code>
                                <strong style={{ fontSize: 12, color: 'var(--ink)' }} className="cc-so-wrap">
                                  {sl.title}
                                </strong>
                                {(sl.reworkRoundsUsed ?? 0) > 0 && (
                                  <Badge tone="default">返工收敛 {sl.reworkRoundsUsed} 轮</Badge>
                                )}
                              </div>
                              <div className="cc-so-flex-wrap">
                                <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                                  {sliceFiles.length} 文件 ·{' '}
                                  <span style={{ color: 'var(--green)' }}>+{sl.additions}</span>/
                                  <span style={{ color: 'var(--red)' }}>-{sl.deletions}</span>
                                </span>
                                {onFocusDiffSlice && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={isSliceFocused ? 'primary' : 'ghost'}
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
                                    style={{ fontSize: 11.5, color: 'var(--text)', lineHeight: 1.4 }}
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
                                style={{ fontSize: 11.5, color: 'var(--amber, var(--red))' }}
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
                  <Badge tone={gate1?.passed === false ? 'red' : 'green'}>
                    {gate1?.passed === false ? '✗' : '✓'} Gate 1 敏感文件
                  </Badge>
                  <Badge tone={gate2?.passed === false ? 'red' : 'green'}>
                    {gate2?.passed === false ? '✗' : '✓'} Gate 2 不变量与测试保护
                    {typeof gate2?.declarativeChecksRun === 'number' && gate2.declarativeChecksRun > 0
                      ? ` (${gate2.declarativeChecksRun} 条学习门禁)`
                      : ''}
                  </Badge>
                  <Badge tone={gate3?.passed === false ? 'amber' : 'green'}>
                    {gate3?.passed === false ? '!' : '✓'} Gate 3 改动规模预算
                  </Badge>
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

                {Array.isArray(gate2?.violations) && gate2!.violations.length > 0 && (
                  <details style={{ fontSize: 11.5, color: 'var(--red)' }}>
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
                    <span style={{ fontSize: 11, color: 'var(--quiet)' }}>变更文件：</span>
                    {touchedFiles.slice(0, 10).map((fp) => (
                      <code key={fp} className="mono cc-so-code-chip">
                        {fp}
                      </code>
                    ))}
                    {touchedFiles.length > 10 && (
                      <span style={{ fontSize: 11, color: 'var(--quiet)' }}>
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
                      className="cc-input"
                      aria-label="驳回优化提案原因"
                      value={rejectNoteVal}
                      onChange={(e) => onChangeRejectNote(run.id, e.target.value)}
                      placeholder="填写驳回原因（将记录到防重复黑名单并反哺自进化记忆，按 Esc 收起）…"
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) {
                          if (e.key === 'Enter') e.preventDefault();
                          return;
                        }
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          e.stopPropagation();
                          onSetShowRejectNoteRunId(null);
                          return;
                        }
                        if (e.key === 'Enter' && !e.shiftKey && rejectNoteVal.trim()) {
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
            );
          })}
        </div>
      )}
    </div>
  );
}
