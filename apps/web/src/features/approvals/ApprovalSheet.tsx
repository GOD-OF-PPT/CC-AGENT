import type { ApprovalDecisionKind, HarnessKind } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { ChevronRightIcon, CloseIcon, FileTextIcon, ShieldIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, HarnessBadge } from '../../components/ui/primitives';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';
import { QuestionCard } from '../workbench/timeline/StructuredCards';
import { extractQuestionsFromApproval } from '../workbench/timeline/structuredTools';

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

interface ApprovalCardProps {
  approval: ApprovalItem;
  onDecide: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onOpenFilePath?: (filePath: string, line?: number) => void;
  /** Enable Y / N / E / Cmd+Enter keyboard acceleration (enabled inside ApprovalSheet) */
  enableKeyboardShortcuts?: boolean;
  onDismiss?: () => void;
}

export function ApprovalCard({
  approval,
  onDecide,
  onOpenFilePath,
  enableKeyboardShortcuts = false,
  onDismiss,
}: ApprovalCardProps) {
  const [showNote, setShowNote] = useState(false);
  const [showRawJson, setShowRawJson] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);

  const questions = extractQuestionsFromApproval(approval.rawInputJson);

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
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDecide(approval.id, decision, decision === 'deny_with_note' ? note.trim() : undefined);
      setShowNote(false);
      setNote('');
    } catch (err) {
      setError(err instanceof Error ? err.message : '审批操作提交失败，请检查网络连接');
    } finally {
      setBusy(false);
    }
  }

  // Keyboard accelerated security decision flow inside ApprovalSheet (⌘⏎ allow, E explain, Esc close)
  useEffect(() => {
    if (!enableKeyboardShortcuts || approval.status !== 'pending' || (questions && questions.length > 0)) {
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (busy) return;
      const target = e.target instanceof Element ? e.target : null;
      const inTextInput = Boolean(target?.closest('input, textarea, [contenteditable="true"]'));

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (showNote) {
          setShowNote(false);
        } else {
          onDismiss?.();
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (showNote && note.trim()) {
          void act('deny_with_note');
        } else if (!showNote) {
          void act('allow_once');
        }
        return;
      }

      if (inTextInput || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === 'e') {
        e.preventDefault();
        setShowNote(true);
        window.setTimeout(() => noteInputRef.current?.focus(), 0);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [enableKeyboardShortcuts, approval.status, approval.id, questions, busy, showNote, note, onDismiss]);

  if (questions && questions.length > 0) {
    return (
      <QuestionCard
        questions={questions}
        interactive={approval.status === 'pending'}
        stepped={questions.length > 1}
        resolvedNote={approval.decisionNote}
        onOpenFilePath={onOpenFilePath}
        onSubmitStructured={async (payload) => {
          await onDecide(approval.id, 'allow_once', JSON.stringify(payload));
        }}
        onSkip={async () => {
          await onDecide(approval.id, 'deny', '用户跳过提问');
        }}
      />
    );
  }

  return (
    <article
      className={`v3-approval-card v3-security-surface status-${approval.status}`}
      data-security-surface="true"
    >
      <div className="v3-approval-head">
        <div className="v3-approval-title-group">
          <span className="v3-approval-shield">
            <ShieldIcon size={15} />
          </span>
          <strong className="v3-approval-title">{approval.title}</strong>
          <HarnessBadge kind={approval.harness} />
        </div>
        <Badge tone={approval.status === 'pending' ? 'amber' : approval.status === 'allowed' ? 'green' : 'red'}>
          {approval.status === 'pending' ? '待审批' : approval.status === 'allowed' ? '已允许' : '已拒绝'}
        </Badge>
      </div>

      {approval.filePath && approval.commandText && (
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

      {(approval.commandText || approval.filePath) && (
        <pre className="cc-code-block v3-approval-code">
          {approval.commandText || approval.filePath}
        </pre>
      )}

      {error && (
        <div style={{ marginTop: 8 }}>
          <Banner tone="error">{error}</Banner>
        </div>
      )}

      {formattedRawJson && (
        <div className="v3-approval-raw-wrap">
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
                disabled={busy}
                onClick={() => void act('deny')}
              >
                拒绝
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => {
                  if (showNote) {
                    setShowNote(false);
                  } else {
                    flushSync(() => setShowNote(true));
                    noteInputRef.current?.focus();
                  }
                }}
              >
                附说明拒绝
                {enableKeyboardShortcuts && <span className="v3-kbd">E</span>}
              </Button>
            </div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy}
              onClick={() => void act('allow_once')}
            >
              允许本次
              {enableKeyboardShortcuts && <span className="v3-kbd">⌘⏎</span>}
            </Button>
          </div>
          {showNote && (
            <div className="v3-approval-note-row">
              <input
                ref={noteInputRef}
                className="cc-input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={
                  isFinePointerDevice()
                    ? '输入拒绝原因，将作为指令反馈给 Agent（⌘⏎ 发送）…'
                    : '输入拒绝原因，点击右侧按钮发送…'
                }
                enterKeyHint="send"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (
                    e.key === 'Enter' &&
                    note.trim() &&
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
                disabled={busy || !note.trim()}
                onClick={() => void act('deny_with_note')}
              >
                发送拒绝
              </Button>
            </div>
          )}
        </div>
      ) : (
        approval.decisionNote && (
          <div className="v3-approval-note-display">备注：{approval.decisionNote}</div>
        )
      )}
    </article>
  );
}

export function ApprovalSheet({
  approval,
  onClose,
  onDecide,
  onOpenFilePath,
}: {
  approval: ApprovalItem | null;
  onClose: () => void;
  onDecide: (id: string, decision: ApprovalDecisionKind, note?: string) => Promise<void>;
  onOpenFilePath?: (filePath: string, line?: number) => void;
}) {
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(Boolean(approval), onClose, 'approval-sheet');

  useEffect(() => {
    if (!approval) return;
    const cleanups: Array<() => void> = [];
    if (backdropRef.current) {
      cleanups.push(attachBackdropTouchLock(backdropRef.current));
    }
    if (panelRef.current) {
      cleanups.push(
        attachTouchScrollGuard(panelRef.current, {
          verticalScrollSelectors: ['.v3-approval-sheet-body', '.v3-approval-code', '.v3-approval-raw-pre'],
          allowSelfVerticalScroll: true,
        }),
      );
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      for (const fn of cleanups) fn();
    };
  }, [approval, onClose]);

  if (!approval) return null;
  return (
    <div
      ref={backdropRef}
      role="dialog"
      aria-modal="true"
      aria-label="审批弹层"
      className="v3-approval-sheet-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="v3-approval-sheet-panel v3-security-surface"
        data-security-surface="true"
      >
        <div className="v3-approval-sheet-head">
          <strong style={{ color: 'var(--ink)', fontSize: 14.5 }}>
            {approval.category === 'user_question' ? '回答 Agent 提问' : '确认高危操作'}
          </strong>
          <button
            type="button"
            className="v3-modal-close-btn"
            title="关闭 (Esc)"
            aria-label="关闭"
            onClick={onClose}
          >
            <CloseIcon size={15} />
          </button>
        </div>
        <div className="v3-approval-sheet-body">
          <ApprovalCard
            approval={approval}
            enableKeyboardShortcuts
            onDismiss={onClose}
            onOpenFilePath={onOpenFilePath}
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
