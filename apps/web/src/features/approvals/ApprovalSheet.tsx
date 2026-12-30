import type { ApprovalDecisionKind, HarnessKind } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { CheckIcon, ChevronRightIcon, CloseIcon, CopyIcon, FileTextIcon, ShieldAlertIcon, ShieldIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, FieldHint, HarnessBadge } from '../../components/ui/primitives';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { formatShortcutForOs, useCopyFeedback } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';
import {
  classifyApprovalResolution,
  isApprovalConflictOrGoneError,
  QuestionCard,
} from '../workbench/timeline/StructuredCards';
import { extractQuestionsFromApproval } from '../workbench/timeline/structuredTools';

export { classifyApprovalResolution };

export interface ApprovalItem {
  id: string;
  taskId: string;
  sessionId: string;
  hostId: string;
  harness: HarnessKind;
  category: string;
  title: string;
  commandText: string | null;
  filePath: string | null;
  rawInputJson?: unknown;
  status: 'pending' | 'allowed' | 'denied';
  decisionNote: string | null;
  requestedAt: string;
  resolvedAt: string | null;
}

export function isQuestionApproval(approval: Pick<ApprovalItem, 'category' | 'rawInputJson'>): boolean {
  return approval.category === 'user_question' || Boolean(extractQuestionsFromApproval(approval.rawInputJson)?.length);
}

export function acceptanceDisposalCopy(approval: Pick<ApprovalItem, 'category' | 'rawInputJson'>) {
  if (approval.category !== 'acceptance_disposal') return null;
  const raw = approval.rawInputJson && typeof approval.rawInputJson === 'object'
    ? approval.rawInputJson as Record<string, unknown>
    : {};
  // Legacy approvals without a disposalAction use merge_push_deploy on the server.
  const scope = (() => {
    switch (raw.disposalAction) {
      case 'report_only': return '登记验收报告并结束任务';
      case 'commit': return '提交工作区变更';
      case 'create_pr': return '提交并推送分支以创建 PR';
      case 'merge': return '合入目标分支';
      case 'merge_and_push': return '合入并推送目标分支';
      default: return '合入并推送目标分支，按配置执行部署';
    }
  })();
  return {
    scope,
    allow: `批准${scope}`,
    deny: '驳回处置',
    denialDestination: '驳回后源任务回到待审查',
    denialEffect: '驳回将取消本次处置契约，源任务回到待审查，工作区成果保留。附说明会记录在验收契约中。',
  };
}

interface ApprovalCardProps {
  approval: ApprovalItem;
  onDecide: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  /** Optional 1-click allow + upgrade session permission to `full_auto` (`极速`) */
  onAllowAndUpgradeFullAuto?: (approval: ApprovalItem) => Promise<void>;
  canUpgradeToFullAuto?: boolean;
  onOpenFilePath?: (filePath: string, line?: number) => void;
  /** Enable Y / N / E / Cmd+Enter keyboard acceleration (enabled inside ApprovalSheet) */
  enableKeyboardShortcuts?: boolean;
  onDismiss?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

function formatApprovalAge(iso: string | null | undefined): { label: string; isStale: boolean } | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return { label: '刚刚发起', isStale: false };
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return { label: `${mins} 分钟前发起`, isStale: mins >= 10 };
  const hours = Math.floor(mins / 60);
  return { label: `${hours} 小时前发起`, isStale: true };
}

export function ApprovalCard({
  approval,
  onDecide,
  onAllowAndUpgradeFullAuto,
  canUpgradeToFullAuto = true,
  onOpenFilePath,
  enableKeyboardShortcuts = false,
  onDismiss,
  onBusyChange,
}: ApprovalCardProps) {
  const [showNote, setShowNote] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);
  const [note, setNote] = useState('');
  const [emptyNoteHint, setEmptyNoteHint] = useState(false);
  const [activeDecision, setActiveDecision] = useState<ApprovalDecisionKind | 'allow_upgrade' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [alreadyResolvedHint, setAlreadyResolvedHint] = useState(false);
  const decidingRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const cmdCopy = useCopyFeedback(1600);
  const rawCopy = useCopyFeedback(1600);
  const busy = activeDecision !== null;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  // Reset local state if card instance is ever reused for a different approval ID without keying
  useEffect(() => {
    decidingRef.current = null;
    setShowNote(false);
    setShowRawJson(false);
    setNote('');
    setEmptyNoteHint(false);
    setActiveDecision(null);
    setError(null);
    setAlreadyResolvedHint(false);
  }, [approval.id]);

  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  useEffect(
    () => () => {
      onBusyChangeRef.current?.(false);
      if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    },
    [],
  );

  const questions = extractQuestionsFromApproval(approval.rawInputJson);
  const ageInfo = useMemo(() => formatApprovalAge(approval.requestedAt), [approval.requestedAt]);

  const formattedRawJson = useMemo(() => {
    if (approval.rawInputJson === undefined || approval.rawInputJson === null) return null;
    try {
      return typeof approval.rawInputJson === 'string'
        ? approval.rawInputJson
        : JSON.stringify(approval.rawInputJson, null, 2);
    } catch {
      return String(approval.rawInputJson);
    }
  }, [approval.rawInputJson]);

  async function act(decision: ApprovalDecisionKind) {
    if (busy || decidingRef.current === approval.id) return;
    if (decision === 'deny_with_note' && !note.trim()) {
      setEmptyNoteHint(true);
      noteInputRef.current?.focus();
      return;
    }
    decidingRef.current = approval.id;
    setActiveDecision(decision);
    setError(null);
    setAlreadyResolvedHint(false);
    setEmptyNoteHint(false);
    try {
      await onDecide(approval.id, decision, decision === 'deny_with_note' ? note.trim() : undefined);
      if (decidingRef.current !== approval.id) return;
      setShowNote(false);
      setNote('');
    } catch (err) {
      if (decidingRef.current !== approval.id) return;
      const isConflictOrGone = isApprovalConflictOrGoneError(err);
      setAlreadyResolvedHint(isConflictOrGone);
      setError(
        formatUiError(
          err,
          isConflictOrGone
            ? '该审批可能已在其他端处理或已失效，请关闭后查看最新状态。'
            : '审批操作提交失败，请检查网络连接',
        ),
      );
    } finally {
      if (decidingRef.current === approval.id) {
        decidingRef.current = null;
        setActiveDecision(null);
      }
    }
  }

  async function actAllowAndUpgrade() {
    if (!onAllowAndUpgradeFullAuto || busy || decidingRef.current === approval.id) return;
    decidingRef.current = approval.id;
    setActiveDecision('allow_upgrade');
    setError(null);
    setAlreadyResolvedHint(false);
    setEmptyNoteHint(false);
    try {
      await onAllowAndUpgradeFullAuto(approval);
      if (decidingRef.current !== approval.id) return;
      setShowNote(false);
      setNote('');
    } catch (err) {
      if (decidingRef.current !== approval.id) return;
      const isConflictOrGone = isApprovalConflictOrGoneError(err);
      setAlreadyResolvedHint(isConflictOrGone);
      setError(
        formatUiError(
          err,
          isConflictOrGone
            ? '该审批可能已在其他端处理或已失效，请关闭后查看最新状态。'
            : '允许并切换极速模式失败，请检查网络连接后重试',
        ),
      );
    } finally {
      if (decidingRef.current === approval.id) {
        decidingRef.current = null;
        setActiveDecision(null);
      }
    }
  }

  const hasQuestions = approval.category === 'user_question' || Boolean(questions?.length);
  const shortcutStateRef = useRef({
    busy,
    showNote,
    onDismiss,
    act,
  });
  shortcutStateRef.current = {
    busy,
    showNote,
    onDismiss,
    act,
  };

  // Keyboard accelerated security decision flow inside ApprovalSheet (⌘⏎ allow, E explain, Esc close).
  // Uses refs so toggling `showNote` or typing into `note` never re-registers after parent useModalFocus.
  useEffect(() => {
    if (!enableKeyboardShortcuts || approval.status !== 'pending' || hasQuestions) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const state = shortcutStateRef.current;
      if (state.busy) return;
      const target = e.target instanceof Element ? e.target : null;
      const inTextInput = Boolean(target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'));

      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (state.showNote) {
          e.preventDefault();
          e.stopPropagation();
          setShowNote(false);
          setEmptyNoteHint(false);
          window.requestAnimationFrame(() =>
            cardRef.current?.querySelector<HTMLButtonElement>('[data-approval-note-toggle]')?.focus(),
          );
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        state.onDismiss?.();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (state.showNote) {
          void state.act('deny_with_note');
        } else {
          void state.act('allow_once');
        }
        return;
      }

      if (inTextInput || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === 'e') {
        e.preventDefault();
        setShowNote(true);
        if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = window.setTimeout(() => {
          focusTimerRef.current = null;
          noteInputRef.current?.focus();
        }, 0);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enableKeyboardShortcuts, approval.status, approval.id, hasQuestions]);

  if (questions && questions.length > 0) {
    return (
      <QuestionCard
        key={approval.id}
        questions={questions}
        interactive={approval.status === 'pending'}
        resolvedStatus={approval.status}
        stepped={questions.length > 1}
        resolvedNote={approval.decisionNote}
        onOpenFilePath={onOpenFilePath}
        onDismiss={onDismiss}
        onBusyChange={onBusyChange}
        onSubmitStructured={async (payload) => {
          await onDecide(approval.id, 'allow_once', JSON.stringify(payload));
        }}
        onSkip={async () => {
          await onDecide(approval.id, 'deny', '用户跳过提问');
        }}
      />
    );
  }

  if (hasQuestions) return <Banner tone="error">暂时无法读取 Agent 提问，请刷新会话后重试。</Banner>;

  const showKeycaps = enableKeyboardShortcuts && isFinePointerDevice();
  const cmdOrFile = approval.commandText || approval.filePath;
  const disposal = acceptanceDisposalCopy(approval);
  const isOptimizationMergeReview = approval.category === 'optimization_review';
  const isRejection = isOptimizationMergeReview || Boolean(disposal);
  const rejectLabel = disposal?.deny ?? (isOptimizationMergeReview ? '驳回丢弃' : '拒绝');
  const resolution = classifyApprovalResolution({
    status: approval.status,
    decisionNote: approval.decisionNote,
    category: disposal ? undefined : approval.category,
  });
  const approvalLabel = disposal && !resolution.isSystemInvalidationOrRemote
    ? approval.status === 'pending' ? '待确认处置' : approval.status === 'allowed' ? '已批准处置' : '已驳回处置'
    : resolution.approvalLabel;

  return (
    <article
      ref={cardRef}
      className={`v3-approval-card ${approval.status === 'pending' ? 'v3-security-surface ' : ''}status-${resolution.surfaceStateClass}`}
      data-security-surface={approval.status === 'pending' ? 'true' : undefined}
    >
      <div className="v3-approval-head">
        <div className="v3-approval-title-group">
          <span className="v3-approval-shield">
            <ShieldIcon size={15} />
          </span>
          <strong className="v3-approval-title">{disposal ? '跨会话验收处置' : approval.title}</strong>
          <HarnessBadge kind={approval.harness} />
          {ageInfo && (
            <span
              className="mono"
              style={{
                fontSize: 11,
                color: ageInfo.isStale && approval.status === 'pending' ? 'var(--amber)' : 'var(--dim)',
              }}
              title={approval.requestedAt}
            >
              {ageInfo.label}
              {ageInfo.isStale && approval.status === 'pending' ? ' · 可能已过时' : ''}
            </span>
          )}
        </div>
        <Badge tone={resolution.badgeTone}>
          {approvalLabel}
        </Badge>
      </div>

      {disposal && (
        <div className="v3-approval-note-display">
          <div>{disposal.scope}</div>
          {approval.status === 'pending' && <div>{disposal.denialEffect}</div>}
        </div>
      )}

      {approval.filePath && (
        <div style={{ marginBottom: 6 }}>
          {onOpenFilePath ? (
            <button
              type="button"
              className="cc-md-file-chip mono"
              onClick={() => onOpenFilePath(approval.filePath!)}
            >
              <FileTextIcon size={11} /> {approval.filePath}
            </button>
          ) : (
            <span className="cc-md-file-chip mono">
              <FileTextIcon size={11} /> {approval.filePath}
            </span>
          )}
        </div>
      )}

      {cmdOrFile && (
        <div className="v3-approval-code-wrap">
          <div className="v3-approval-code-bar">
            <span className="v3-approval-code-kind mono">
              {approval.commandText ? '执行命令' : '目标路径'}
            </span>
            <button
              type="button"
              className={`cc-mini-btn v3-approval-copy-btn${cmdCopy.state === 'ok' ? ' is-ok' : cmdCopy.state === 'fail' ? ' is-fail' : ''}`}
              aria-label="复制审批内容"
              onClick={() => void cmdCopy.copy(cmdOrFile)}
            >
              {cmdCopy.state === 'ok' ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
              <span>
                {cmdCopy.state === 'ok' ? '已复制' : cmdCopy.state === 'fail' ? '复制失败' : '复制'}
              </span>
            </button>
          </div>
          <pre className="cc-code-block v3-approval-code">{cmdOrFile}</pre>
        </div>
      )}

      {error && (
        <div style={{ marginTop: 8 }}>
          <Banner
            tone="error"
            onDismiss={() => setError(null)}
            action={
              alreadyResolvedHint && onDismiss ? (
                <Button type="button" size="sm" onClick={onDismiss}>
                  关闭并查看最新状态
                </Button>
              ) : undefined
            }
          >
            {error}
          </Banner>
        </div>
      )}

      {formattedRawJson && (
        <div className="v3-approval-raw-wrap">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <button
              type="button"
              className="v3-approval-raw-toggle"
              aria-expanded={showRawJson}
              onClick={() => setShowRawJson((v) => !v)}
            >
              <ChevronRightIcon size={11} className={`v3-chev-svg ${showRawJson ? 'open' : ''}`} />
              <span>{showRawJson ? '收起原始参数 (JSON)' : '查看完整原始参数 (JSON)'}</span>
            </button>
            {showRawJson && (
              <button
                type="button"
                className={`cc-mini-btn v3-approval-copy-btn${rawCopy.state === 'ok' ? ' is-ok' : rawCopy.state === 'fail' ? ' is-fail' : ''}`}
                onClick={() => void rawCopy.copy(formattedRawJson)}
              >
                {rawCopy.state === 'ok' ? '已复制' : rawCopy.state === 'fail' ? '复制失败' : '复制 JSON'}
              </button>
            )}
          </div>
          {showRawJson && (
            <pre className="v3-approval-raw-pre mono">{formattedRawJson}</pre>
          )}
        </div>
      )}

      {approval.status === 'pending' ? (
        <div className="v3-approval-actions-wrap">
          <div className="v3-approval-actions v3-approval-actions-split">
            <div className="v3-approval-actions-reject">
              <Button
                type="button"
                variant="danger"
                size="sm"
                loading={activeDecision === 'deny'}
                loadingLabel={isRejection ? '驳回中…' : '拒绝中…'}
                disabled={busy}
                onClick={() => void act('deny')}
              >
                {rejectLabel}
              </Button>
              <Button
                data-approval-note-toggle="true"
                type="button"
                size="sm"
                aria-expanded={showNote}
                disabled={busy}
                onClick={() => {
                  if (showNote) {
                    setShowNote(false);
                    setEmptyNoteHint(false);
                  } else {
                    flushSync(() => setShowNote(true));
                    noteInputRef.current?.focus();
                  }
                }}
              >
                {showNote ? '收起说明' : isRejection ? '附说明驳回' : '附说明拒绝'}
                {showKeycaps && !showNote && <span className="v3-kbd">E</span>}
              </Button>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {!isRejection &&
                !hasQuestions &&
                Boolean(onAllowAndUpgradeFullAuto) &&
                canUpgradeToFullAuto && (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    loading={activeDecision === 'allow_upgrade'}
                    loadingLabel="切极速中…"
                    disabled={busy}
                    data-tip="允许本次并将当前会话切换为「极速」模式，后续提交/推送/发布命令不再重复询问"
                    onClick={() => void actAllowAndUpgrade()}
                  >
                    <ShieldAlertIcon size={13} /> 允许并切为极速
                  </Button>
                )}
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={activeDecision === 'allow_once'}
                loadingLabel={disposal ? '处置中…' : isOptimizationMergeReview ? '合入中…' : '允许中…'}
                disabled={busy}
                onClick={() => void act('allow_once')}
              >
                {disposal?.allow ?? (isOptimizationMergeReview ? '批准合入' : '允许本次')}
                {showKeycaps && <span className="v3-kbd">{formatShortcutForOs('⌘⏎')}</span>}
              </Button>
            </div>
          </div>
          {showNote && (
            <>
              <div
                className="v3-approval-note-row"
                data-escape-trap="true"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key !== 'Escape' || e.defaultPrevented || busy) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setShowNote(false);
                  setEmptyNoteHint(false);
                  cardRef.current
                    ?.querySelector<HTMLButtonElement>('[data-approval-note-toggle]')
                    ?.focus();
                }}
              >
                <input
                  ref={noteInputRef}
                  className="cc-input"
                  aria-label={isRejection ? '驳回原因' : '拒绝原因'}
                  value={note}
                  onChange={(e) => {
                    setNote(e.target.value);
                    if (emptyNoteHint && e.target.value.trim()) setEmptyNoteHint(false);
                  }}
                  placeholder={
                    disposal ? '输入驳回原因（将记录在本次验收契约中）…' : isOptimizationMergeReview
                      ? '输入驳回原因（将记录到黑名单并反哺自进化记忆）…'
                      : isFinePointerDevice()
                        ? `输入拒绝原因，将作为指令反馈给 Agent（${formatShortcutForOs('⌘⏎')} 发送）…`
                        : '输入拒绝原因，点击右侧按钮发送…'
                  }
                  enterKeyHint="send"
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (
                      e.key === 'Enter' &&
                      !e.shiftKey &&
                      (isFinePointerDevice() || e.metaKey || e.ctrlKey)
                    ) {
                      e.preventDefault();
                      void act('deny_with_note');
                    }
                  }}
                />
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  loading={activeDecision === 'deny_with_note'}
                  loadingLabel="发送中…"
                  disabled={busy || !note.trim()}
                  onClick={() => void act('deny_with_note')}
                >
                  {isRejection ? '发送驳回' : '发送拒绝'}
                </Button>
              </div>
              {emptyNoteHint && (
                <FieldHint tone="warn">
                  {`请先填写${isRejection ? '驳回' : '拒绝'}原因，或直接点击「${rejectLabel}」`}
                </FieldHint>
              )}
            </>
          )}
        </div>
      ) : (
        resolution.displayNote && (
          <div className="v3-approval-note-display">备注：{resolution.displayNote}</div>
        )
      )}
    </article>
  );
}

export function ApprovalSheet({
  approval,
  onClose,
  onDecide,
  onAllowAndUpgradeFullAuto,
  canUpgradeToFullAuto = true,
  onOpenFilePath,
}: {
  approval: ApprovalItem | null;
  onClose: () => void;
  onDecide: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onAllowAndUpgradeFullAuto?: (approval: ApprovalItem) => Promise<void>;
  canUpgradeToFullAuto?: boolean;
  onOpenFilePath?: (filePath: string, line?: number) => void;
}) {
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [cardBusy, setCardBusy] = useState(false);

  useEffect(() => {
    setCardBusy(false);
  }, [approval?.id]);

  useBackDismiss(
    Boolean(approval),
    () => {
      if (cardBusy) return false;
      onClose();
      return true;
    },
    'approval-sheet',
  );

  useModalFocus({
    open: Boolean(approval),
    containerRef: panelRef,
    onClose,
    canClose: !cardBusy,
    // ApprovalCard handles Escape first when closing note input; fallback handled here when not prevented
    handleEscape: true,
  });

  const isOpen = Boolean(approval);

  useEffect(() => {
    if (!isOpen) return;
    const cleanups: Array<() => void> = [];
    const releaseBodyLock = acquireModelSheetBodyLock();
    cleanups.push(releaseBodyLock);
    if (backdropRef.current) {
      cleanups.push(attachBackdropTouchLock(backdropRef.current));
    }
    if (panelRef.current) {
      cleanups.push(
        attachTouchScrollGuard(panelRef.current, {
          verticalScrollSelectors: ['.v3-approval-sheet-body', '.v3-approval-code', '.v3-approval-raw-pre'],
          horizontalScrollSelectors: ['.v3-q-stepper'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [isOpen]);

  if (!approval) return null;
  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="审批弹层"
      className="v3-approval-sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !cardBusy) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="v3-approval-sheet-panel v3-security-surface"
        data-security-surface="true"
      >
        <div className="v3-approval-sheet-head">
          <strong style={{ color: 'var(--ink)', fontSize: 14.5 }}>
            {isQuestionApproval(approval)
              ? '回答 Agent 提问'
              : approval.category === 'acceptance_disposal'
                ? '确认验收处置'
                : approval.category === 'optimization_review'
                  ? '确认自优化合入提案'
                  : '确认高危操作'}
          </strong>
          <button
            type="button"
            className="v3-modal-close-btn"
            data-tip="关闭 (Esc)"
            aria-label="关闭"
            disabled={cardBusy}
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>
        <div className="v3-approval-sheet-body">
          <ApprovalCard
            key={approval.id}
            approval={approval}
            enableKeyboardShortcuts
            onBusyChange={setCardBusy}
            onDismiss={() => {
              if (!cardBusy) onClose();
            }}
            onOpenFilePath={onOpenFilePath}
            canUpgradeToFullAuto={canUpgradeToFullAuto}
            onAllowAndUpgradeFullAuto={
              onAllowAndUpgradeFullAuto
                ? async (ap) => {
                    await onAllowAndUpgradeFullAuto(ap);
                    onClose();
                  }
                : undefined
            }
            onDecide={async (id, d, n) => {
              await onDecide(id, d, n);
              onClose();
            }}
          />
        </div>
      </div>
    </div>
  );
}
