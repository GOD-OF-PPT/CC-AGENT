import type { GitDiffFile, HarnessKind, ToolQuestionAnswerItem, ToolTodoItem } from '@cc-agent/protocol';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FilePenIcon,
  FileTextIcon,
  KeyIcon,
  RefreshIcon,
} from '../../../components/ui/icons';
import { MarkdownContent } from '../../../components/ui/MarkdownContent';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import { Button } from '../../../components/ui/primitives';
import { ApiError, tasksApi, type ThreadCheckpointItem } from '../../../lib/api';
import { copyTextToClipboard, isFinePointerDevice } from '../../../lib/mobileTouch';
import { formatShortcutForOs, useCopyFeedback } from '../../../lib/shortcuts';
import { formatUiError } from '../../../lib/uiError';
import { isSecretQuestion, maskQuestionAnswer, questionIndex, type InteractiveQuestionItem } from './structuredTools';
import { classifyTimelineError } from './timelineFormat';

export type ApprovalResolutionKind =
  | 'pending'
  | 'readonly_pending'
  | 'allowed'
  | 'denied'
  | 'skipped'
  | 'remote_resolved'
  | 'expired_host_interrupted'
  | 'expired';

export type ApprovalReceiptTone = 'ok' | 'err' | 'warn' | 'info' | 'muted';
export type ApprovalBadgeTone = 'default' | 'blue' | 'green' | 'amber' | 'red' | 'purple';

export interface ClassifyApprovalResolutionInput {
  status?: 'pending' | 'allowed' | 'denied' | 'expired' | 'readonly_pending';
  decisionNote?: string | null;
  category?: string | null;
  isQuestion?: boolean;
  hasAnswers?: boolean;
  localSkipped?: boolean;
}

export interface ApprovalResolutionClassification {
  kind: ApprovalResolutionKind;
  approvalLabel: string;
  questionLabel: string;
  receiptTone: ApprovalReceiptTone;
  badgeTone: ApprovalBadgeTone;
  surfaceStateClass: 'pending' | 'allowed' | 'denied' | 'remote' | 'skipped' | 'expired';
  displayNote: string | null;
  isSystemInvalidationOrRemote: boolean;
}

const REMOTE_RESOLVED_NOTE_RE =
  /^(?:已在远端(?:\/桌面端)?处理|已在其他端处理|approval_resolved_remotely)$/i;
const HOST_INTERRUPTED_EXPIRED_NOTE_RE =
  /^(?:已失效[（(]宿主机(?:中断|离线|断连|重启)[^）)]*[）)]|host_(?:interrupted|offline|restarted))$/i;
const GENERIC_EXPIRED_NOTE_RE =
  /^(?:已失效(?:[（(][^）)]+[）)])?|已过期|superseded_by_[a-z0-9_]+|session\s+cancelled)$/i;
const SKIPPED_QUESTION_NOTE_RE = /^(?:用户跳过提问|已跳过提问|skipped)$/i;

function humanizeSystemDecisionNote(rawNote: string): string | null {
  if (!rawNote) return null;
  if (/^superseded_by_executor_switch$/i.test(rawNote)) {
    return '切换执行器后原待审批项已自动失效';
  }
  if (/^approval_resolved_remotely$/i.test(rawNote)) {
    return '已在远端/桌面端处理';
  }
  if (/^session\s+cancelled$/i.test(rawNote)) {
    return '宿主机会话已取消，审批已失效';
  }
  return rawNote;
}

export function approvalDecisionConflict(err: unknown): 'in_flight' | 'remote' | 'expired' | null {
  if (err instanceof ApiError) {
    const body = err.body && typeof err.body === 'object' ? err.body as { code?: unknown } : null;
    if (body?.code === 'approval_in_flight') return 'in_flight';
    if (body?.code === 'session_inactive' || err.status === 404) return 'expired';
    if (body?.code === 'approval_not_pending') return 'remote';
  }
  if (err instanceof Error) {
    if (/Approval not found|已失效|已不存在|session.*not\s+active/i.test(err.message)) return 'expired';
    if (/already\s+(?:resolved|decided)|已在远端|审批已处理|not\s+pending/i.test(err.message)) return 'remote';
  }
  return null;
}

export function ApprovalReadback({ onRefresh }: { onRefresh: () => Promise<void> }) {
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function refresh() {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await onRefresh();
    } catch (err) {
      setError(formatUiError(err, '刷新审批状态失败，请重试'));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }
  return (
    <>
      <Button type="button" size="sm" disabled={busy} onClick={() => void refresh()}>
        {busy ? '刷新中…' : error ? '重试刷新状态' : '刷新状态'}
      </Button>
      {error && <span role="alert">{error}</span>}
    </>
  );
}

export function classifyApprovalResolution(
  input: ClassifyApprovalResolutionInput,
): ApprovalResolutionClassification {
  const rawNote = typeof input.decisionNote === 'string' ? input.decisionNote.trim() : '';
  const displayNote = humanizeSystemDecisionNote(rawNote);
  const isMergeReview =
    input.category === 'optimization_review' || input.category === 'acceptance_disposal';

  if (input.status === 'readonly_pending' && !input.hasAnswers && !input.localSkipped) {
    return {
      kind: 'readonly_pending',
      approvalLabel: isMergeReview ? '待确认合入（只读）' : '待审批（只读）',
      questionLabel: '待处理（只读）',
      receiptTone: 'warn',
      badgeTone: 'amber',
      surfaceStateClass: 'pending',
      displayNote,
      isSystemInvalidationOrRemote: false,
    };
  }

  if (input.status === 'pending' && !input.hasAnswers && !input.localSkipped) {
    return {
      kind: 'pending',
      approvalLabel: isMergeReview ? '待确认合入' : '待审批',
      questionLabel: '待你回答',
      receiptTone: 'warn',
      badgeTone: 'amber',
      surfaceStateClass: 'pending',
      displayNote,
      isSystemInvalidationOrRemote: false,
    };
  }

  if (
    input.status === 'allowed' ||
    (Boolean(input.isQuestion) &&
      Boolean(input.hasAnswers) &&
      !input.localSkipped &&
      input.status !== 'denied')
  ) {
    return {
      kind: 'allowed',
      approvalLabel: isMergeReview ? '已批准合入' : '已允许',
      questionLabel: '✓ 已回答',
      receiptTone: 'ok',
      badgeTone: 'green',
      surfaceStateClass: 'allowed',
      displayNote,
      isSystemInvalidationOrRemote: false,
    };
  }

  if (REMOTE_RESOLVED_NOTE_RE.test(rawNote)) {
    return {
      kind: 'remote_resolved',
      approvalLabel: '已在远端处理',
      questionLabel: '已在远端处理',
      receiptTone: 'info',
      badgeTone: 'blue',
      surfaceStateClass: 'remote',
      displayNote,
      isSystemInvalidationOrRemote: true,
    };
  }

  if (HOST_INTERRUPTED_EXPIRED_NOTE_RE.test(rawNote)) {
    return {
      kind: 'expired_host_interrupted',
      approvalLabel: '已失效（宿主机中断）',
      questionLabel: '已失效（宿主机中断）',
      receiptTone: 'muted',
      badgeTone: 'default',
      surfaceStateClass: 'expired',
      displayNote,
      isSystemInvalidationOrRemote: true,
    };
  }

  if (GENERIC_EXPIRED_NOTE_RE.test(rawNote)) {
    return {
      kind: 'expired',
      approvalLabel: '已失效',
      questionLabel: '已失效',
      receiptTone: 'muted',
      badgeTone: 'default',
      surfaceStateClass: 'expired',
      displayNote,
      isSystemInvalidationOrRemote: true,
    };
  }

  if (input.localSkipped || SKIPPED_QUESTION_NOTE_RE.test(rawNote)) {
    return {
      kind: 'skipped',
      approvalLabel: '已跳过',
      questionLabel: '已跳过',
      receiptTone: 'warn',
      badgeTone: 'amber',
      surfaceStateClass: 'skipped',
      displayNote,
      isSystemInvalidationOrRemote: false,
    };
  }

  if (input.status === 'expired' || input.status === undefined) {
    return {
      kind: 'expired',
      approvalLabel: '已失效',
      questionLabel: rawNote ? '已失效' : '未作答（已过期）',
      receiptTone: 'muted',
      badgeTone: 'default',
      surfaceStateClass: 'expired',
      displayNote,
      isSystemInvalidationOrRemote: Boolean(rawNote),
    };
  }

  if (input.isQuestion) {
    return {
      kind: 'skipped',
      approvalLabel: '已跳过',
      questionLabel: '已跳过',
      receiptTone: 'warn',
      badgeTone: 'amber',
      surfaceStateClass: 'skipped',
      displayNote,
      isSystemInvalidationOrRemote: false,
    };
  }

  return {
    kind: 'denied',
    approvalLabel: isMergeReview ? '已驳回丢弃' : '已拒绝',
    questionLabel: '已跳过',
    receiptTone: 'err',
    badgeTone: 'red',
    surfaceStateClass: 'denied',
    displayNote,
    isSystemInvalidationOrRemote: false,
  };
}

export interface StructuredQuestionAnswerPayload {
  answers: Record<string, string>;
  answersById: Record<string, string[]>;
  answersByIndex: Array<{
    index: number;
    id?: string;
    header?: string;
    question: string;
    answers: string[];
    isSecret?: boolean;
  }>;
  summary: string;
}

export interface QuestionDraftState {
  selectedByIdx: Record<number, string[]>;
  customByIdx: Record<number, string>;
  activeQ: number;
  revealedByIdx: Record<number, boolean>;
}

type QuestionAction = 'submit' | 'skip';
type PendingQuestionAction = { status: 'pending'; action: QuestionAction; startedAt: number };
export type QuestionSubmission =
  | PendingQuestionAction
  | { status: 'failed'; action: QuestionAction; message: string; conflict: ReturnType<typeof approvalDecisionConflict> }
  | { status: 'succeeded'; action: QuestionAction; answers: Record<number, string> }
  | null;

const QUESTION_LOADING_DELAY_MS = 150;

export function createEmptyQuestionDraft(): QuestionDraftState {
  return {
    selectedByIdx: {},
    customByIdx: {},
    activeQ: 0,
    revealedByIdx: {},
  };
}

export function countAnsweredDraftQuestions(
  questions: readonly InteractiveQuestionItem[],
  draft: QuestionDraftState,
): number {
  return questions.reduce((acc, _, qi) => {
    const chosen = draft.selectedByIdx[qi] ?? [];
    const custom = (draft.customByIdx[qi] ?? '').trim();
    return acc + (chosen.length > 0 || custom.length > 0 ? 1 : 0);
  }, 0);
}

const RECOMMENDED_OPT_RE = /(?:建议|推荐|默认|recommended|default)/i;

function stripMarkdownLinksPlain(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseResolvedNoteToAnswerMap(
  note: string | null | undefined,
  questions: readonly InteractiveQuestionItem[],
): { summary: string | null; byIndex: Record<number, string>; hasSecret: boolean } {
  const byIndex: Record<number, string> = {};
  const sensitive = questions.some(isSecretQuestion);
  if (!note?.trim()) return { summary: null, byIndex, hasSecret: sensitive };
  const trimmed = note.trim();
  const fallback = sensitive ? '••••••' : trimmed;
  if (!trimmed.startsWith('{')) return { summary: fallback, byIndex, hasSecret: sensitive };

  // Old receipts may contain plaintext alongside a mask in the same summary.
  // Resolve each answer against the prompt before allowing it into the preview.
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    let hasSecret = sensitive;
    const secretIds = new Set<string>();
    function add(index: number, value: unknown, flagged = false) {
      if (index < 0 || byIndex[index] !== undefined) return;
      const values = Array.isArray(value) ? value : [value];
      const text = values
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean)
        .join('、');
      const isSec = Boolean(flagged || (questions[index] && isSecretQuestion(questions[index]!)));
      if (isSec) hasSecret = true;
      if (text) byIndex[index] = isSec ? '••••••' : text;
    }
    if (Array.isArray(obj.answersByIndex)) {
      obj.answersByIndex.forEach((entry, position) => {
        if (!entry || typeof entry !== 'object') return;
        const row = entry as Record<string, unknown>;
        const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : undefined;
        const label = typeof row.question === 'string' ? row.question.trim() : undefined;
        const index = typeof row.index === 'number' ? row.index : id ? undefined : position;
        const rowSecret = isSecretQuestion(row);
        if (rowSecret) {
          hasSecret = true;
          if (id) secretIds.add(id);
        }
        const target = questionIndex(questions, id, label, index);
        if (id && questions[target]?.id !== id) return;
        add(
          target,
          row.answers,
          rowSecret || (index !== undefined && Boolean(questions[index] && isSecretQuestion(questions[index]!))),
        );
      });
    }
    if (obj.answersById && typeof obj.answersById === 'object' && !Array.isArray(obj.answersById)) {
      for (const [id, value] of Object.entries(obj.answersById)) {
        const cleanId = id.trim();
        const index = questions.findIndex((q) => q.id === cleanId);
        if (index >= 0) add(index, value, secretIds.has(cleanId));
      }
    }
    const answerLines: string[] = [];
    if (obj.answers && typeof obj.answers === 'object' && !Array.isArray(obj.answers)) {
      for (const [key, value] of Object.entries(obj.answers)) {
        const matches = questions.filter((q) => q.question === key || q.id === key || q.header === key);
        if (matches.length === 1) add(questions.indexOf(matches[0]!), value);
        const rawVal = String(value ?? '').trim();
        if (rawVal) answerLines.push(`- ${key}: ${rawVal}`);
      }
    }
    const summary = hasSecret
      ? '••••••'
      : typeof obj.summary === 'string' && obj.summary.trim()
        ? obj.summary.trim()
        : answerLines.length > 0
          ? answerLines.join('\n')
          : fallback;
    return { summary, byIndex, hasSecret };
  } catch {
    return { summary: fallback, byIndex, hasSecret: sensitive };
  }
}

/** Drop any legacy free-form note before the timeline indexes a sensitive receipt. */
export function safeQuestionReceipt(
  note: string | null,
  questions: readonly InteractiveQuestionItem[],
): string | null {
  if (!note) return note;
  const { byIndex, hasSecret } = parseResolvedNoteToAnswerMap(note, questions);
  if (!hasSecret) return note;
  if (!Object.keys(byIndex).length) return '••••••';
  const answersByIndex = questions.map((q, index) => ({
    index,
    id: q.id,
    answers: byIndex[index] ? [byIndex[index]] : [],
  }));
  return JSON.stringify({ answersByIndex });
}

export function TodoCard({ todos }: { todos: ToolTodoItem[] }) {
  const doneCount = todos.filter((t) => t.status === 'completed').length;
  const activeItem = todos.find((t) => t.status === 'in_progress');

  return (
    <div className="v3-struct-card v3-todo-card" role="region" aria-label="任务清单">
      <div className="v3-struct-card-head">
        <span className="v3-struct-card-title">
          <CheckIcon size={13} /> 任务清单
        </span>
        <span className="v3-struct-card-meta mono">
          {doneCount}/{todos.length} 已完成
        </span>
      </div>
      {activeItem?.activeForm && (
        <div className="v3-todo-active-hint">正在执行：{activeItem.activeForm}</div>
      )}
      <ul className="v3-todo-list">
        {todos.map((item, idx) => {
          const glyph =
            item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○';
          return (
            <li key={idx} className={`v3-todo-row status-${item.status}`}>
              <span className="v3-todo-glyph mono" aria-hidden="true">
                {glyph}
              </span>
              <span className="v3-todo-text">{item.content}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function extractPlanTitle(markdown: string): string {
  const match = markdown.match(/^\s*#{1,6}\s+(.+)$/m);
  return match?.[1]?.trim() || '实施计划';
}

export function ProposedPlanCard({
  blockId,
  planMarkdown,
  isTaskMode,
  isLatestPlan = true,
  forceExpand = false,
  onOpenFilePath,
  onZoomImage,
  resolveLocalImageUrl,
  onRunCommandInTerminal,
  onSendDirect,
  onQuoteText,
}: {
  blockId: string;
  planMarkdown: string;
  isTaskMode: boolean;
  isLatestPlan?: boolean;
  forceExpand?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onZoomImage: (src: string, alt?: string, filePath?: string) => void;
  resolveLocalImageUrl?: (filePath: string) => string | null;
  onRunCommandInTerminal?: (command: string) => void;
  onSendDirect?: (text: string) => Promise<void>;
  onQuoteText?: (snippet: string, blockId?: string) => void;
}) {
  const title = extractPlanTitle(planMarkdown);
  const lineCount = planMarkdown.split('\n').length;
  const shouldFold = lineCount > 20 || planMarkdown.length > 900;
  const [expanded, setExpanded] = useState(false);
  const { state: copyState, copy } = useCopyFeedback(1600);
  const [sending, setSending] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const staleExecConfirm = useConfirmArm(3500);
  const isCollapsed = shouldFold && !expanded && !forceExpand;

  function handleDownload() {
    try {
      const blob = new Blob([planMarkdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'plan.md';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch {
      setActionError('导出计划文件失败，请使用「复制」按钮保存内容');
    }
  }

  async function runExecutePlan() {
    if (!onSendDirect || sending) return;
    setSending(true);
    setActionError(null);
    try {
      await onSendDirect('请按上述计划开始实施。');
    } catch (err) {
      setActionError(formatUiError(err, '发送执行计划指令失败，请重试'));
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="v3-struct-card v3-plan-card" role="region" aria-label={`实施计划：${title}`}>
      <div className="v3-struct-card-head">
        <span className="v3-struct-card-title">
          <FileTextIcon size={13} /> {title}
        </span>
        <div className="v3-struct-card-actions">
          <button
            type="button"
            className={`cc-mini-btn${copyState === 'ok' ? ' is-ok' : copyState === 'fail' ? ' is-fail' : ''}`}
            onClick={() => void copy(planMarkdown)}
          >
            {copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          </button>
          <button type="button" className="cc-mini-btn" onClick={handleDownload}>
            下载 .md
          </button>
          {onQuoteText && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                const snippet =
                  planMarkdown.length > 600
                    ? `${planMarkdown.slice(0, 600)}…\n（仅引用前 600 字）`
                    : planMarkdown;
                onQuoteText(snippet, blockId);
              }}
            >
              提修改意见
            </button>
          )}
          {isTaskMode && onSendDirect && (
            <Button
              type="button"
              size="sm"
              variant={isLatestPlan === false ? 'default' : 'primary'}
              loading={sending}
              loadingLabel="发送中…"
              disabled={sending}
              onClick={() => {
                if (isLatestPlan === false) {
                  staleExecConfirm.trigger(() => void runExecutePlan());
                } else {
                  void runExecutePlan();
                }
              }}
            >
              {staleExecConfirm.armed
                ? '确认执行历史计划？'
                : isLatestPlan === false
                  ? '执行此历史计划'
                  : '按此计划执行'}
            </Button>
          )}
        </div>
      </div>
      {actionError && (
        <div className="v3-tool-err-inline" role="alert" style={{ margin: '0 12px 8px' }}>
          {actionError}
        </div>
      )}

      <div
        data-msg-body={blockId}
        className={`v3-plan-body ${isCollapsed ? 'is-collapsed' : ''}`}
      >
        <MarkdownContent
          text={planMarkdown}
          onOpenFilePath={onOpenFilePath}
          onZoomImage={onZoomImage}
          resolveLocalImageUrl={resolveLocalImageUrl}
          onRunCommandInTerminal={onRunCommandInTerminal}
        />
      </div>

      {shouldFold && !forceExpand && (
        <div className="v3-plan-fold-bar">
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起计划' : `展开完整计划 (${lineCount} 行)`}
          </button>
        </div>
      )}
    </div>
  );
}

export function QuestionCard({
  questions: rawQuestions,
  interactive,
  variant = 'inline',
  stepped,
  forceExpand = false,
  disabledReason,
  resolvedStatus,
  resolvedNote,
  resolvedAnswers,
  bannerNotice,
  headerActions,
  draft: controlledDraft,
  onChangeDraft,
  submission: controlledSubmission,
  onOpenFilePath,
  onSendDirect,
  onSubmitStructured,
  onSkip,
  onRequestCollapse,
  onRefreshApproval,
  readbackPending = false,
  approvalRequest = false,
  onBusyChange,
}: {
  questions: InteractiveQuestionItem[];
  interactive: boolean;
  variant?: 'inline' | 'docked';
  stepped?: boolean;
  forceExpand?: boolean;
  disabledReason?: string;
  /** Explicit resolution status so skipped/readonly/expired questions never falsely render "✓ 已回答" */
  resolvedStatus?: 'pending' | 'allowed' | 'denied' | 'expired' | 'readonly_pending';
  resolvedNote?: string | null;
  resolvedAnswers?: ToolQuestionAnswerItem[];
  bannerNotice?: ReactNode;
  headerActions?: ReactNode;
  draft?: QuestionDraftState;
  onChangeDraft?: (updater: (prev: QuestionDraftState) => QuestionDraftState) => void;
  submission?: {
    value: QuestionSubmission;
    replace: (previous: QuestionSubmission, next: QuestionSubmission) => boolean;
  };
  onOpenFilePath?: (filePath: string, line?: number) => void;
  onSendDirect?: (text: string) => Promise<void>;
  onSubmitStructured?: (
    payload: StructuredQuestionAnswerPayload,
    summaryText: string,
  ) => Promise<void>;
  onSkip?: () => Promise<void>;
  onRequestCollapse?: () => void;
  onRefreshApproval?: () => Promise<void>;
  readbackPending?: boolean;
  approvalRequest?: boolean;
  onBusyChange?: (busy: boolean) => void;
}) {
  const questions = useMemo(
    () => rawQuestions.map((q) => isSecretQuestion(q) ? { ...q, isSecret: true } : q),
    [rawQuestions],
  );
  const hasSecret = questions.some((q) => q.isSecret);
  const [internalDraft, setInternalDraft] = useState<QuestionDraftState>(createEmptyQuestionDraft);
  const draft = controlledDraft ?? internalDraft;
  const [localSubmission, setLocalSubmission] = useState<QuestionSubmission>(null);
  const submissionRef = useRef<QuestionSubmission>(null);
  const submission = controlledSubmission ? controlledSubmission.value : localSubmission;
  const pending = submission?.status === 'pending' ? submission : null;
  const failure = submission?.status === 'failed' ? submission : null;
  const receipt = submission?.status === 'succeeded' ? submission : null;
  const submitted = Boolean(receipt);
  const localSkipped = receipt?.action === 'skip';
  const terminalConflict = (!resolvedStatus || resolvedStatus === 'pending') &&
    (failure?.conflict === 'remote' || failure?.conflict === 'expired');
  const submitting = pending !== null;
  const [loadingRequest, setLoadingRequest] = useState<PendingQuestionAction | null>(null);
  const loadingAction = pending === loadingRequest ? pending?.action : undefined;

  // Compare request identities synchronously, including two actions in the same event batch.
  function replaceSubmission(previous: QuestionSubmission, next: QuestionSubmission) {
    if (controlledSubmission) {
      if (!controlledSubmission.replace(previous, next)) return false;
    } else {
      if (submissionRef.current !== previous) return false;
      setLocalSubmission(next);
    }
    submissionRef.current = next;
    return true;
  }

  function isLocked() {
    const latest = submissionRef.current;
    return submitting || latest?.status === 'pending' || latest?.status === 'succeeded' ||
      (latest?.status === 'failed' && (latest.conflict === 'remote' || latest.conflict === 'expired'));
  }

  const updateDraft = (updater: (prev: QuestionDraftState) => QuestionDraftState) => {
    if (isLocked()) return;
    setValidationError(null);
    setValidationQi(null);
    if (onChangeDraft) {
      onChangeDraft(updater);
    } else {
      setInternalDraft(updater);
    }
  };

  const selectedByIdx = draft.selectedByIdx;
  const customByIdx = draft.customByIdx;
  const revealedByIdx = draft.revealedByIdx;
  const activeQ = Math.max(0, Math.min(draft.activeQ, Math.max(0, questions.length - 1)));
  const isStepped = stepped ?? (variant === 'docked' && questions.length > 1);

  const [receiptOpen, setReceiptOpen] = useState(false);
  const [recommendFeedback, setRecommendFeedback] = useState<{
    message: string;
    undo?: {
      selectedByIdx: Record<number, string[]>;
      customByIdx: Record<number, string>;
    };
  } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [validationQi, setValidationQi] = useState<number | null>(null);
  const skipConfirm = useConfirmArm(3500);
  const disarmSkipConfirm = skipConfirm.disarm;
  const tabsBaseId = useId();
  const advanceTimerRef = useRef<number | null>(null);
  const freeInputRef = useRef<HTMLInputElement | null>(null);
  const stepperRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  const questionSetSignature = useMemo(
    () => questions.map((q, idx) => `${q.id ?? idx}:${q.question}`).join('\u0001'),
    [questions],
  );
  const prevQuestionSetSignatureRef = useRef(questionSetSignature);
  useEffect(() => {
    if (prevQuestionSetSignatureRef.current === questionSetSignature) return;
    prevQuestionSetSignatureRef.current = questionSetSignature;
    disarmSkipConfirm();
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
    submissionRef.current = null;
    setLocalSubmission(null);
    setReceiptOpen(false);
    setRecommendFeedback(null);
    setValidationError(null);
    setValidationQi(null);
    if (!controlledDraft) {
      setInternalDraft(createEmptyQuestionDraft());
    }
  }, [questionSetSignature, controlledDraft, disarmSkipConfirm]);

  useEffect(() => {
    if (!pending) {
      setLoadingRequest(null);
      return;
    }
    const remaining = QUESTION_LOADING_DELAY_MS - (Date.now() - pending.startedAt);
    if (remaining <= 0) {
      setLoadingRequest(pending);
      return;
    }
    const id = window.setTimeout(() => setLoadingRequest(pending), remaining);
    return () => window.clearTimeout(id);
  }, [pending]);

  useEffect(() => {
    onBusyChange?.(submitting);
  }, [submitting, onBusyChange]);

  useEffect(() => {
    return () => {
      onBusyChangeRef.current?.(false);
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
      }
    };
  }, []);

  // Keep active step pill scrolled into view on mobile horizontal stepper
  useEffect(() => {
    if (!isStepped || !stepperRef.current) return;
    stepperRef.current
      .querySelector<HTMLElement>('.v3-q-step-pill.is-current')
      ?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  }, [isStepped, activeQ]);

  const activeQuestionForFocus = questions[activeQ];
  const activeFreeTextFocusKey =
    activeQuestionForFocus && activeQuestionForFocus.options.length === 0
      ? `${activeQ}:${activeQuestionForFocus.id ?? ''}:${activeQuestionForFocus.question}`
      : null;

  // Auto-focus free-text-only input on fine-pointer desktops when docked
  useEffect(() => {
    if (variant !== 'docked' || !interactive || submitted || submitting || !activeFreeTextFocusKey) return;
    if (!isFinePointerDevice()) return;
    const id = window.setTimeout(() => {
      freeInputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(id);
  }, [variant, interactive, submitted, submitting, activeFreeTextFocusKey]);

  // Focus and reveal the question flagged by empty-answer inline validation.
  useEffect(() => {
    if (!validationError || validationQi === null) return;
    const item = cardRef.current?.querySelector<HTMLElement>(
      `.v3-question-item[data-question-index="${validationQi}"]`,
    );
    const input = item?.querySelector<HTMLInputElement>('.v3-question-other-input');
    const option = item?.querySelector<HTMLInputElement>(
      'input[type="radio"], input[type="checkbox"]',
    );
    const target = input ?? option;
    target?.focus?.();
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [validationError, validationQi, activeQ]);

  const recommendedByIdx = useMemo(() => {
    const map: Record<number, string> = {};
    questions.forEach((q, qi) => {
      const rec = q.options.find(
        (opt) =>
          RECOMMENDED_OPT_RE.test(opt.label) ||
          (opt.description ? RECOMMENDED_OPT_RE.test(opt.description) : false),
      );
      if (rec) map[qi] = rec.label;
    });
    return map;
  }, [questions]);

  const recommendedCount = Object.keys(recommendedByIdx).length;
  const pendingRecommendedCount = useMemo(
    () =>
      Object.keys(recommendedByIdx).filter((qiStr) => {
        const qi = Number(qiStr);
        return (
          (selectedByIdx[qi] ?? []).length === 0 &&
          !(customByIdx[qi] ?? '').trim()
        );
      }).length,
    [recommendedByIdx, customByIdx, selectedByIdx],
  );

  const { resolvedSummary, answerByIndex, noteHasSecret } = useMemo(() => {
    const fromNote = parseResolvedNoteToAnswerMap(resolvedNote, questions);
    const mergedByIndex: Record<number, string> = { ...receipt?.answers, ...fromNote.byIndex };
    if (resolvedAnswers && resolvedAnswers.length > 0) {
      resolvedAnswers.forEach((ans, aIdx) => {
        const matchIdx = questionIndex(questions, ans.questionItemId, ans.question, aIdx);
        if (matchIdx >= 0) mergedByIndex[matchIdx] = maskQuestionAnswer(questions, ans).answer;
      });
    }
    return {
      resolvedSummary: fromNote.summary,
      answerByIndex: mergedByIndex,
      noteHasSecret: fromNote.hasSecret,
    };
  }, [resolvedNote, resolvedAnswers, questions, receipt]);

  const hasResolvedAnswers = Boolean(resolvedAnswers && resolvedAnswers.length > 0);
  const hasAnyResolvedAnswer = hasResolvedAnswers || Object.keys(answerByIndex).length > 0;
  const effectiveStatus = submitted
    ? localSkipped
      ? 'denied'
      : 'allowed'
    : terminalConflict ? 'denied' : resolvedStatus;
  const effectiveNote = terminalConflict
    ? failure?.conflict === 'remote' ? '已在远端/桌面端处理' : '已失效'
    : resolvedNote;
  const resolution = useMemo(
    () =>
      classifyApprovalResolution({
        status: effectiveStatus,
        decisionNote: effectiveNote,
        isQuestion: true,
        hasAnswers: hasAnyResolvedAnswer || (submitted && !localSkipped),
        localSkipped,
      }),
    [effectiveStatus, effectiveNote, hasAnyResolvedAnswer, submitted, localSkipped],
  );
  const isAnswered = !interactive || submitted || hasResolvedAnswers || terminalConflict;
  const showReceiptBody = forceExpand || receiptOpen;

  if (isAnswered) {
    const firstTitle = stripMarkdownLinksPlain(
      `${questions[0]?.header ? `${questions[0].header} · ` : ''}${questions[0]?.question ?? '交互式提问'}`,
    );
    const firstAnsPreview = answerByIndex[0]
      ? answerByIndex[0].length > 48
        ? `${answerByIndex[0].slice(0, 48)}…`
        : answerByIndex[0]
      : '';
    return (
      <div className={`v3-question-receipt status-${resolution.surfaceStateClass}`}>
        <button
          type="button"
          className="v3-approval-receipt-head"
          onClick={() => setReceiptOpen((v) => !v)}
          aria-expanded={showReceiptBody}
        >
          <ChevronRightIcon size={11} className={`v3-chev-svg ${showReceiptBody ? 'open' : ''}`} />
          <span className={`v3-approval-receipt-status ${resolution.receiptTone}`}>
            {resolution.questionLabel}
          </span>
          <span className="v3-approval-receipt-title">
            {firstTitle}
            {questions.length > 1 ? `（共 ${questions.length} 题）` : ''}
            {firstAnsPreview ? ` · ${firstAnsPreview}` : ''}
          </span>
        </button>
        {(terminalConflict || readbackPending) && onRefreshApproval && (
          <ApprovalReadback onRefresh={onRefreshApproval} />
        )}
        {headerActions}
        {showReceiptBody && (
          <div className="v3-question-receipt-body">
            {questions.map((q, qi) => {
              const ans = answerByIndex[qi];
              return (
                <div key={qi} className="v3-question-receipt-item">
                  <div className="v3-question-receipt-q">
                    {questions.length > 1 && (
                      <span className="v3-question-receipt-num mono">{qi + 1}.</span>
                    )}
                    {q.header && <span className="v3-question-header-tag">{q.header}</span>}
                    <div className="v3-question-prompt-md">
                      <MarkdownContent
                        text={q.question}
                        onOpenFilePath={onOpenFilePath}
                      />
                    </div>
                  </div>
                  {ans && (
                    <div className="v3-question-receipt-ans">
                      <CheckIcon size={11} />
                      <span>{q.isSecret ? '••••••' : ans}</span>
                    </div>
                  )}
                  {q.options.length > 0 && (
                    <span className="v3-question-receipt-opts">
                      可选项：{q.options.map((o) => o.label).join(' / ')}
                    </span>
                  )}
                </div>
              );
            })}
            {resolution.isSystemInvalidationOrRemote &&
              resolution.displayNote &&
              Object.keys(answerByIndex).length === 0 && (
                <div className="v3-approval-receipt-note">
                  备注：{hasSecret || noteHasSecret ? resolution.questionLabel : resolution.displayNote}
                </div>
              )}
            {!resolution.isSystemInvalidationOrRemote &&
              resolvedSummary &&
              Object.keys(answerByIndex).length === 0 && (
                <pre
                  className="cc-code-block"
                  style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11.5 }}
                >
                  {hasSecret || noteHasSecret ? '••••••' : resolvedSummary}
                </pre>
              )}
          </div>
        )}
      </div>
    );
  }

  function cancelAdvance() {
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }

  function setActiveQ(nextIdx: number) {
    cancelAdvance();
    const clamped = Math.max(0, Math.min(nextIdx, Math.max(0, questions.length - 1)));
    if (clamped === activeQ) return;
    updateDraft((prev) => ({ ...prev, activeQ: clamped }));
  }

  function hasAnswerForIndex(qIdx: number): boolean {
    return (
      (selectedByIdx[qIdx] ?? []).length > 0 ||
      Boolean((customByIdx[qIdx] ?? '').trim())
    );
  }

  function emptyAnswerMessage(qIdx: number): string {
    const q = questions[qIdx];
    const prefix =
      questions.length > 1 ? `${q?.header?.trim() || `第 ${qIdx + 1} 题`}：` : '';
    if (q?.isSecret) {
      return `${prefix}请填写敏感凭证后再提交（不能为空或只输入空格）。`;
    }
    if (q && q.options.length > 0) {
      return `${prefix}请先选择一项或填写自定义回答后再提交。`;
    }
    return `${prefix}请填写回答内容后再提交（不能为空或只输入空格）。`;
  }

  function showQuestionValidation(qIdx: number) {
    const safeIdx = Math.max(0, Math.min(qIdx, Math.max(0, questions.length - 1)));
    if (safeIdx !== activeQ) setActiveQ(safeIdx);
    setValidationQi(safeIdx);
    setValidationError(emptyAnswerMessage(safeIdx));
  }

  function showEmptyAnswerValidation() {
    let target = activeQ;
    if (hasAnswerForIndex(activeQ)) {
      const firstUnanswered = questions.findIndex((_, idx) => !hasAnswerForIndex(idx));
      if (firstUnanswered >= 0) target = firstUnanswered;
    }
    showQuestionValidation(target);
  }

  function toggleOption(qIdx: number, label: string, multiSelect: boolean) {
    if (isLocked()) return;
    if (failure) replaceSubmission(failure, null);
    setRecommendFeedback(null);
    let deselected = false;
    updateDraft((prev) => {
      const cur = prev.selectedByIdx[qIdx] ?? [];
      const nextChosen = multiSelect
        ? cur.includes(label)
          ? cur.filter((x) => x !== label)
          : [...cur, label]
        : cur.length === 1 && cur[0] === label
          ? ((deselected = true), [])
          : [label];
      return {
        ...prev,
        activeQ: qIdx,
        selectedByIdx: { ...prev.selectedByIdx, [qIdx]: nextChosen },
        ...(!multiSelect && nextChosen.length > 0
          ? { customByIdx: { ...prev.customByIdx, [qIdx]: '' } }
          : {}),
      };
    });

    if (!multiSelect && !deselected && qIdx < questions.length - 1) {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
      }
      advanceTimerRef.current = window.setTimeout(() => {
        updateDraft((prev) => {
          let nextTarget = qIdx + 1;
          for (let i = qIdx + 1; i < questions.length; i++) {
            const hasSel =
              (prev.selectedByIdx[i] ?? []).length > 0 || (prev.customByIdx[i] ?? '').trim().length > 0;
            if (!hasSel) {
              nextTarget = i;
              break;
            }
          }
          return { ...prev, activeQ: Math.min(nextTarget, questions.length - 1) };
        });
      }, 300);
    }
  }

  function applyRecommendedOptions() {
    if (isLocked()) return;
    if (failure) replaceSubmission(failure, null);
    const pendingEntries = Object.entries(recommendedByIdx).filter(([qiStr]) =>
      !hasAnswerForIndex(Number(qiStr)),
    );
    if (pendingEntries.length === 0) {
      setRecommendFeedback((prev) => ({
        message: '推荐题均已作答，已保留你的手选与自定义输入，不会覆盖现有答案。',
        ...(prev?.undo ? { undo: prev.undo } : {}),
      }));
      return;
    }
    const pendingMap = new Map<number, string>();
    const undo: {
      selectedByIdx: Record<number, string[]>;
      customByIdx: Record<number, string>;
    } = { selectedByIdx: {}, customByIdx: {} };
    for (const [qiStr, label] of pendingEntries) {
      const qi = Number(qiStr);
      pendingMap.set(qi, label);
      undo.selectedByIdx[qi] = [...(selectedByIdx[qi] ?? [])];
      undo.customByIdx[qi] = customByIdx[qi] ?? '';
    }
    updateDraft((prev) => {
      const nextSel = { ...prev.selectedByIdx };
      const nextCustom = { ...prev.customByIdx };
      for (const [qi, label] of pendingMap) {
        const stillUnanswered =
          (prev.selectedByIdx[qi] ?? []).length === 0 &&
          !(prev.customByIdx[qi] ?? '').trim();
        if (!stillUnanswered) continue;
        nextSel[qi] = [label];
        // Never clear hand-picked multi-select options or custom text.
        nextCustom[qi] = prev.customByIdx[qi] ?? '';
      }
      return { ...prev, selectedByIdx: nextSel, customByIdx: nextCustom };
    });
    setRecommendFeedback({
      message: `已为 ${pendingMap.size} 道未作答的推荐题填入建议项，已有手选/自定义答案已保留。`,
      undo,
    });
  }

  function undoRecommendedOptions() {
    const snapshot = recommendFeedback?.undo;
    if (!snapshot || isLocked()) return;
    updateDraft((prev) => ({
      ...prev,
      selectedByIdx: { ...prev.selectedByIdx, ...snapshot.selectedByIdx },
      customByIdx: { ...prev.customByIdx, ...snapshot.customByIdx },
    }));
    setRecommendFeedback(null);
  }

  function buildAnswerPayload(): StructuredQuestionAnswerPayload {
    const answers: Record<string, string> = {};
    const answersById: Record<string, string[]> = {};
    const answersByIndex: Array<{
      index: number;
      id?: string;
      header?: string;
      question: string;
      answers: string[];
      isSecret?: boolean;
    }> = [];

    const lines = questions.map((q, qi) => {
      const chosen = [...(selectedByIdx[qi] ?? [])];
      const custom = (customByIdx[qi] ?? '').trim();
      if (custom) chosen.push(custom);
      if (chosen.length > 0) {
        answers[q.question] = chosen.join('、');
        if (q.id) {
          answersById[q.id] = chosen;
        }
      }
      answersByIndex.push({
        index: qi,
        ...(q.id ? { id: q.id } : {}),
        ...(q.header ? { header: q.header } : {}),
        question: q.question,
        answers: chosen,
        ...(q.isSecret ? { isSecret: true } : {}),
      });
      const ans = chosen.length > 0 ? (q.isSecret ? '••••••' : chosen.join('、')) : '（未选择）';
      const prefix = q.header ? `[${q.header}] ` : '';
      return `- ${prefix}${q.question}: ${ans}`;
    });

    const summary = `针对你的提问，我的回答：\n${lines.join('\n')}`;
    return { answers, answersById, answersByIndex, summary };
  }

  const answeredCount = countAnsweredDraftQuestions(questions, draft);
  const hasAnyAnswer = answeredCount > 0;
  const canSubmit = Boolean(onSubmitStructured || onSendDirect) && !disabledReason;

  async function runAction(action: QuestionAction) {
    if (isLocked() || disabledReason || submitted) return;
    if (action === 'submit') {
      if (!canSubmit) return;
      if (!hasAnyAnswer) {
        showEmptyAnswerValidation();
        return;
      }
    } else if (!onSkip) {
      return;
    }
    setValidationError(null);
    setValidationQi(null);
    if (hasSecret) updateDraft((prev) => ({ ...prev, revealedByIdx: {} }));
    const request: PendingQuestionAction = { status: 'pending', action, startedAt: Date.now() };
    if (!replaceSubmission(submission, request)) return;
    cancelAdvance();
    skipConfirm.disarm();
    const payload = action === 'submit' ? buildAnswerPayload() : null;
    try {
      if (!payload) {
        await onSkip?.();
      } else if (onSubmitStructured) {
        await onSubmitStructured(payload, payload.summary);
      } else if (onSendDirect) {
        await onSendDirect(payload.summary);
      }
    } catch (err) {
      const conflict = approvalRequest ? approvalDecisionConflict(err) : null;
      // Keep recovery guidance without displaying a diagnostic that can echo the RPC note.
      const safeError = hasSecret && err instanceof ApiError
        ? new ApiError(err.status, `HTTP ${err.status}`, undefined, {
            isTimeout: err.isTimeout || err.status === 504,
            isNetwork: err.isNetwork,
          })
        : undefined;
      replaceSubmission(request, {
        status: 'failed',
        action,
        conflict,
        message: conflict === 'in_flight'
          ? '另一端正在提交这条提问，请稍后刷新或重试。'
          : hasSecret && err instanceof ApiError && err.status === 503
          ? '目标宿主机当前离线，请确认宿主机在线后重试。'
          : formatUiError(
            hasSecret ? safeError : err,
            action === 'submit' ? '提交回答失败，请重试' : '跳过提问失败，请重试',
          ),
      });
      return;
    }

    const nextLocal: Record<number, string> = {};
    for (const row of payload?.answersByIndex ?? []) {
      if (row.answers.length > 0) {
        nextLocal[row.index] = row.isSecret ? '••••••' : row.answers.join('、');
      }
    }
    replaceSubmission(request, { status: 'succeeded', action, answers: nextLocal });
  }

  function handleSkip() {
    if (!onSkip || isLocked() || disabledReason) return;
    if (answeredCount > 0) {
      skipConfirm.trigger(() => void runAction('skip'));
      return;
    }
    void runAction('skip');
  }

  const visibleQuestionIndices = isStepped ? [activeQ] : questions.map((_, idx) => idx);

  return (
    <div
      ref={cardRef}
      className={`v3-struct-card v3-question-card ${variant === 'docked' ? 'is-docked' : ''}`}
      role="region"
      aria-label="需要你确认的问题"
      tabIndex={0}
      data-escape-trap={onRequestCollapse || submitting ? 'true' : undefined}
      onKeyDownCapture={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Escape') {
          if (e.defaultPrevented) return;
          if (isLocked()) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          if (skipConfirm.armed) {
            e.preventDefault();
            e.stopPropagation();
            skipConfirm.disarm();
            return;
          }
          if (onRequestCollapse) {
            e.preventDefault();
            e.stopPropagation();
            onRequestCollapse();
          }
        }
      }}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (isLocked()) {
          if (
            e.key === 'Enter' ||
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'Home' ||
            e.key === 'End' ||
            /^[1-9]$/.test(e.key)
          ) {
            e.preventDefault();
            e.stopPropagation();
          }
          return;
        }
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          if (!canSubmit) return;
          if (!hasAnyAnswer) {
            showEmptyAnswerValidation();
            return;
          }
          void runAction('submit');
          return;
        }
        const inTextInput =
          e.target instanceof HTMLTextAreaElement ||
          (e.target instanceof HTMLInputElement &&
            e.target.type !== 'radio' &&
            e.target.type !== 'checkbox');

        if (inTextInput) return;

        if (isStepped && e.key === 'ArrowLeft' && activeQ > 0) {
          e.preventDefault();
          e.stopPropagation();
          setActiveQ(activeQ - 1);
          return;
        }
        if (isStepped && e.key === 'ArrowRight' && activeQ < questions.length - 1) {
          e.preventDefault();
          e.stopPropagation();
          setActiveQ(activeQ + 1);
          return;
        }
        if (isStepped && e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          setActiveQ(0);
          return;
        }
        if (isStepped && e.key === 'End') {
          e.preventDefault();
          e.stopPropagation();
          setActiveQ(questions.length - 1);
          return;
        }

        const digit = Number(e.key);
        if (Number.isInteger(digit) && digit >= 1 && digit <= 9) {
          const q = questions[activeQ];
          const opt = q?.options?.[digit - 1];
          if (q && opt) {
            e.preventDefault();
            e.stopPropagation();
            toggleOption(activeQ, opt.label, Boolean(q.multiSelect));
          }
        }
      }}
    >
      <div className="v3-struct-card-head">
        <span className="v3-struct-card-title">
          <span className="v3-q-badge-mark" aria-hidden="true">?</span>
          <span>
            {questions.length > 1
              ? isStepped
                ? `待你回答 · ${activeQ + 1} / ${questions.length}`
                : `Agent 提问（共 ${questions.length} 题）`
              : questions[0]?.header || '待你回答'}
          </span>
        </span>
        <div className="v3-q-head-right">
          {recommendedCount > 0 && (
            <button
              type="button"
              className="cc-mini-btn"
              disabled={submitting}
              onClick={applyRecommendedOptions}
              title={
                pendingRecommendedCount > 0
                  ? `仅为 ${pendingRecommendedCount} 道尚未作答的推荐题填入建议项；已有手选/自定义答案将保留`
                  : '推荐题均已作答，点击不会覆盖现有手选或自定义答案'
              }
            >
              {pendingRecommendedCount === recommendedCount
                ? `一键选建议项（${recommendedCount}）`
                : pendingRecommendedCount > 0
                  ? `一键选建议项（${pendingRecommendedCount}/${recommendedCount} 未答）`
                  : '一键选建议项（已保留手选）'}
            </button>
          )}
          <span className="v3-struct-card-meta mono v3-kbd-only">
            {isStepped
              ? `1–9 选 · ←/→ 切题 · ${formatShortcutForOs('⌘⏎')} 提交`
              : `1–9 快选 · ${formatShortcutForOs('⌘⏎')} 提交`}
          </span>
          {headerActions}
        </div>
      </div>

      {bannerNotice && <div className="v3-q-banner-notice">{bannerNotice}</div>}

      {recommendFeedback && (
        <div
          className="v3-q-recommend-feedback"
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 8,
            margin: '0 12px 8px',
            fontSize: 12,
            color: 'var(--dim)',
          }}
        >
          <span>{recommendFeedback.message}</span>
          {recommendFeedback.undo && (
            <button
              type="button"
              className="cc-mini-btn"
              disabled={submitting}
              onClick={undoRecommendedOptions}
            >
              撤销填入
            </button>
          )}
        </div>
      )}

      {isStepped && questions.length > 1 && (
        <div ref={stepperRef} className="v3-q-stepper" role="tablist" aria-label="问题步骤">
          {questions.map((q, qi) => {
            const done =
              (selectedByIdx[qi] ?? []).length > 0 || (customByIdx[qi] ?? '').trim().length > 0;
            const current = qi === activeQ;
            return (
              <button
                key={qi}
                id={`${tabsBaseId}-tab-${qi}`}
                type="button"
                role="tab"
                aria-selected={current}
                aria-controls={`${tabsBaseId}-panel-${qi}`}
                tabIndex={current ? 0 : -1}
                disabled={submitting}
                className={`v3-q-step-pill ${current ? 'is-current' : ''} ${done ? 'is-done' : ''}`}
                onClick={() => setActiveQ(qi)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229 || isLocked()) return;
                  let nextIdx: number | null = null;
                  if (e.key === 'ArrowLeft') {
                    nextIdx = (qi - 1 + questions.length) % questions.length;
                  } else if (e.key === 'ArrowRight') {
                    nextIdx = (qi + 1) % questions.length;
                  } else if (e.key === 'Home') {
                    nextIdx = 0;
                  } else if (e.key === 'End') {
                    nextIdx = questions.length - 1;
                  }
                  if (nextIdx === null) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setActiveQ(nextIdx);
                  stepperRef.current
                    ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                    [nextIdx]?.focus();
                }}
              >
                <span className="v3-q-step-idx mono">{done ? '✓' : qi + 1}</span>
                <span className="v3-q-step-label">{q.header || `问题 ${qi + 1}`}</span>
              </button>
            );
          })}
        </div>
      )}

      <div className="v3-question-list">
        {visibleQuestionIndices.map((qi) => {
          const q = questions[qi]!;
          const chosen = selectedByIdx[qi] ?? [];
          const isMulti = Boolean(q.multiSelect);
          const isSecret = Boolean(q.isSecret);
          const allowOther = q.options.length === 0 || q.isOther !== false;
          const isCurrent = qi === activeQ;
          const revealed = Boolean(revealedByIdx[qi]);

          return (
            <div
              key={qi}
              data-question-index={qi}
              id={isStepped && questions.length > 1 ? `${tabsBaseId}-panel-${qi}` : undefined}
              role={isStepped && questions.length > 1 ? 'tabpanel' : undefined}
              aria-labelledby={
                isStepped && questions.length > 1 ? `${tabsBaseId}-tab-${qi}` : undefined
              }
              className={`v3-question-item ${isCurrent ? 'is-active' : ''} ${validationQi === qi ? 'is-invalid' : ''}`}
              onClick={submitting ? undefined : () => setActiveQ(qi)}
            >
              {((!isStepped && q.header) || isMulti || isSecret) && (
                <div className="v3-question-prompt">
                  {!isStepped && q.header && (
                    <span className="v3-question-header-tag">{q.header}</span>
                  )}
                  {isMulti && <span className="v3-question-multi-hint">可多选</span>}
                  {isSecret && (
                    <span className="v3-question-secret-tag">
                      <KeyIcon size={10} /> 敏感输入 · 自动脱敏
                    </span>
                  )}
                </div>
              )}

              <div className="v3-question-prompt-md">
                {!isStepped && questions.length > 1 && (
                  <span className="v3-question-receipt-num mono" style={{ marginRight: 6 }}>
                    {qi + 1}.
                  </span>
                )}
                <MarkdownContent
                  text={q.question}
                  onOpenFilePath={onOpenFilePath}
                />
              </div>

              {q.options.length > 0 && (
                <div className="v3-question-options">
                  {q.options.map((opt, oi) => {
                    const checked = chosen.includes(opt.label);
                    return (
                      <label
                        key={oi}
                        className={`v3-question-opt ${checked ? 'is-selected' : ''}`}
                      >
                        <input
                          type={isMulti ? 'checkbox' : 'radio'}
                          name={`q-${variant}-${qi}`}
                          checked={checked}
                          disabled={submitting}
                          onClick={(e) => {
                            if (!isMulti && checked) {
                              e.preventDefault();
                              toggleOption(qi, opt.label, false);
                            }
                          }}
                          onChange={() => {
                            toggleOption(qi, opt.label, isMulti);
                          }}
                        />
                        <span className="v3-question-opt-num mono">{oi + 1}</span>
                        <span className="v3-question-opt-content">
                          <span className="v3-question-opt-label">{opt.label}</span>
                          {opt.description && (
                            <span className="v3-question-opt-desc">{opt.description}</span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}

              {allowOther && (
                <div className={isSecret ? 'v3-q-secret-row' : undefined}>
                  <input
                    ref={q.options.length === 0 && qi === activeQ ? freeInputRef : undefined}
                    type={isSecret && (!revealed || submitting) ? 'password' : 'text'}
                    className="v3-question-other-input"
                    value={customByIdx[qi] ?? ''}
                    disabled={submitting}
                    aria-invalid={validationQi === qi ? true : undefined}
                    aria-describedby={validationQi === qi ? 'v3-q-validation-error' : undefined}
                    autoComplete={isSecret ? 'off' : undefined}
                    spellCheck={isSecret ? false : undefined}
                    placeholder={
                      isSecret
                        ? '输入敏感凭证（提交后自动脱敏，不落库明文）…'
                        : q.options.length === 0
                          ? '输入你的回答…'
                          : '其他（自定义补充回答）…'
                    }
                    onFocus={() => setActiveQ(qi)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229 || isLocked()) return;
                      if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!hasAnswerForIndex(qi)) {
                          showQuestionValidation(qi);
                          return;
                        }
                        if (isStepped && qi < questions.length - 1) {
                          let nextUnanswered = -1;
                          for (let i = qi + 1; i < questions.length; i++) {
                            const hasSel =
                              (selectedByIdx[i] ?? []).length > 0 ||
                              (customByIdx[i] ?? '').trim().length > 0;
                            if (!hasSel) {
                              nextUnanswered = i;
                              break;
                            }
                          }
                          if (nextUnanswered >= 0) {
                            setActiveQ(nextUnanswered);
                            return;
                          }
                        }
                        if (hasAnyAnswer && canSubmit) {
                          void runAction('submit');
                        }
                      }
                    }}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (failure) replaceSubmission(failure, null);
                      setRecommendFeedback(null);
                      updateDraft((prev) => ({
                        ...prev,
                        customByIdx: { ...prev.customByIdx, [qi]: val },
                        ...(!isMulti && val.trim().length > 0
                          ? { selectedByIdx: { ...prev.selectedByIdx, [qi]: [] } }
                          : {}),
                      }));
                    }}
                  />
                  {isSecret && (
                    <button
                      type="button"
                      className="cc-mini-btn v3-q-secret-toggle"
                      disabled={submitting}
                      aria-pressed={revealed}
                      onClick={() =>
                        updateDraft((prev) => ({
                          ...prev,
                          revealedByIdx: { ...prev.revealedByIdx, [qi]: !revealed },
                        }))
                      }
                    >
                      {revealed ? '隐藏' : '显示'}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {validationError && (
        <div
          id="v3-q-validation-error"
          className="v3-q-submit-error v3-q-validation-error"
          role="alert"
        >
          <span className="v3-q-submit-error-text">{validationError}</span>
        </div>
      )}

      {failure && (
        <div className="v3-q-submit-error" role="alert">
          <span className="v3-q-submit-error-text">{failure.message}</span>
          {failure.conflict === 'in_flight' && onRefreshApproval && <ApprovalReadback onRefresh={onRefreshApproval} />}
          {!disabledReason &&
            (failure.action === 'skip' ? onSkip : canSubmit && hasAnyAnswer) && (
              <Button type="button" size="sm" onClick={() => void runAction(failure.action)}>
                重试{failure.action === 'skip' ? '跳过' : '提交'}
              </Button>
            )}
        </div>
      )}

      <div className="v3-question-footer">
        <div className="v3-question-footer-left">
          {isStepped && questions.length > 1 ? (
            <div className="v3-q-nav-btns">
              <button
                type="button"
                className="cc-mini-btn v3-q-nav-btn"
                disabled={submitting || activeQ <= 0}
                aria-label="上一题"
                onClick={() => setActiveQ(activeQ - 1)}
              >
                <span aria-hidden="true">←</span>
                <span className="v3-q-nav-label">上一题</span>
              </button>
              <button
                type="button"
                className="cc-mini-btn v3-q-nav-btn"
                disabled={submitting || activeQ >= questions.length - 1}
                aria-label="下一题"
                onClick={() => setActiveQ(activeQ + 1)}
              >
                <span className="v3-q-nav-label">下一题</span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          ) : null}
          <span className="v3-struct-card-meta mono v3-q-progress-meta">
            {disabledReason ||
              (questions.length > 1 && answeredCount > 0 && answeredCount < questions.length
                ? `已答 ${answeredCount}/${questions.length}（余 ${questions.length - answeredCount} 题未选）`
                : `已答 ${answeredCount}/${questions.length}`)}
          </span>
        </div>
        <div className="v3-question-footer-right">
          {onSkip && (
            <Button
              type="button"
              size="sm"
              disabled={submitting || Boolean(disabledReason)}
              variant={skipConfirm.armed ? 'danger' : 'ghost'}
              onClick={handleSkip}
            >
              {loadingAction === 'skip'
                ? '跳过中…'
                : skipConfirm.armed ? `确认放弃已答 ${answeredCount} 题并跳过？` : '跳过提问'}
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={submitting || !canSubmit}
            onClick={() => void runAction('submit')}
          >
            {loadingAction === 'submit'
              ? '发送中…'
              : questions.length > 1 && answeredCount > 0 && answeredCount < questions.length
                ? `提交已答 (${answeredCount}/${questions.length})`
                : '提交回答'}
          </Button>
        </div>
      </div>
    </div>
  );
}

const MAX_INLINE_ROLLUP_LINES = 180;

function formatDiffFileAsText(file: GitDiffFile): string {
  const lines = file.lines.map((ln) => {
    const prefix = ln.kind === 'add' ? '+' : ln.kind === 'del' ? '-' : ln.kind === 'hunk' ? '' : ' ';
    return `${prefix}${ln.text}`;
  });
  return `--- a/${file.path}\n+++ b/${file.path}\n${lines.join('\n')}`;
}

export function TurnRollupCard({
  checkpoint,
  taskId,
  onOpenTurnDiff,
  onOpenFilePath,
  onToggleExpand,
}: {
  checkpoint: ThreadCheckpointItem;
  taskId?: string | null;
  onOpenTurnDiff?: (turnSeq: number) => void;
  onOpenFilePath?: (filePath: string) => void;
  onToggleExpand?: () => void;
}) {
  const files = Array.isArray(checkpoint.authoredFiles) ? checkpoint.authoredFiles : [];
  const [showAll, setShowAll] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<Record<string, boolean>>({});
  const [diffFilesByPath, setDiffFilesByPath] = useState<Record<string, GitDiffFile> | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [showSpinner, setShowSpinner] = useState(false);
  const [diffErr, setDiffErr] = useState<string | null>(null);
  const [diffRetrySeq, setDiffRetrySeq] = useState(0);
  const [copiedPathState, setCopiedPathState] = useState<{ path: string; ok: boolean } | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const visibleFiles = showAll ? files : files.slice(0, 6);
  const extraCount = Math.max(0, files.length - visibleFiles.length);
  const hasAnyExpanded = Object.values(expandedFiles).some(Boolean);

  useEffect(() => {
    if (!hasAnyExpanded || !taskId || diffFilesByPath !== null || diffLoading) return;
    let cancelled = false;
    setDiffLoading(true);
    setDiffErr(null);
    const spinTimer = window.setTimeout(() => {
      if (!cancelled) setShowSpinner(true);
    }, 200);

    tasksApi
      .checkpointDiff(taskId, checkpoint.turnSeq, 'turn')
      .then((res) => {
        if (cancelled) return;
        const map: Record<string, GitDiffFile> = {};
        for (const f of res.files ?? []) {
          map[f.path] = f;
        }
        setDiffFilesByPath(map);
      })
      .catch((err) => {
        if (!cancelled) {
          setDiffErr(formatUiError(err, '加载本轮 Diff 失败'));
        }
      })
      .finally(() => {
        window.clearTimeout(spinTimer);
        if (!cancelled) {
          setDiffLoading(false);
          setShowSpinner(false);
        }
      });

    return () => {
      cancelled = true;
      window.clearTimeout(spinTimer);
    };
  }, [hasAnyExpanded, taskId, checkpoint.turnSeq, diffFilesByPath, diffLoading, diffRetrySeq]);

  function toggleInlineFileDiff(filePath: string) {
    onToggleExpand?.();
    setExpandedFiles((prev) => ({
      ...prev,
      [filePath]: !prev[filePath],
    }));
  }

  return (
    <div className="v3-turn-rollup-card" role="region" aria-label={`回合 #${checkpoint.turnSeq} 文件改动汇总`}>
      <div className="v3-turn-rollup-head">
        <span className="v3-turn-rollup-title">
          <FilePenIcon size={13} />
          <span>
            本轮修改 <strong>{files.length}</strong> 个文件
          </span>
          <span className="v3-diff-stat mono">
            <span className="add">+{checkpoint.additions}</span>{' '}
            <span className="del">−{checkpoint.deletions}</span>
          </span>
        </span>
        {onOpenTurnDiff && (
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => onOpenTurnDiff(checkpoint.turnSeq)}
          >
            右侧查看完整 Diff
          </button>
        )}
      </div>

      {visibleFiles.length > 0 && (
        <div className="v3-turn-rollup-files">
          {visibleFiles.map((filePath) => {
            const isOpen = Boolean(expandedFiles[filePath]);
            const fileDiff = diffFilesByPath?.[filePath];
            const totalLines = fileDiff?.lines?.length ?? 0;
            const cappedLines = fileDiff ? fileDiff.lines.slice(0, MAX_INLINE_ROLLUP_LINES) : [];

            return (
              <div key={filePath} className="v3-turn-rollup-file-block">
                <div className="v3-turn-rollup-file-row">
                  <button
                    type="button"
                    className="v3-turn-rollup-file mono"
                    title={onOpenFilePath ? `打开文件：${filePath}` : `查看本轮 Diff：${filePath}`}
                    onClick={() => {
                      if (onOpenFilePath) onOpenFilePath(filePath);
                      else onOpenTurnDiff?.(checkpoint.turnSeq);
                    }}
                  >
                    <FilePenIcon size={12} />
                    <span className="v3-turn-rollup-filepath">{filePath}</span>
                  </button>
                  {fileDiff && (
                    <span className="v3-diff-stat mono">
                      {fileDiff.additions > 0 && <span className="add">+{fileDiff.additions}</span>}
                      {fileDiff.deletions > 0 && <span className="del">−{fileDiff.deletions}</span>}
                    </span>
                  )}
                  {taskId && (
                    <button
                      type="button"
                      className={`v3-turn-rollup-diff-btn ${isOpen ? 'active' : ''}`}
                      aria-expanded={isOpen}
                      onClick={() => toggleInlineFileDiff(filePath)}
                    >
                      <ChevronRightIcon size={11} className={`v3-chev-svg ${isOpen ? 'open' : ''}`} />
                      <span>{isOpen ? '收起' : 'Diff'}</span>
                    </button>
                  )}
                </div>

                {isOpen && (
                  <div className="v3-turn-rollup-inline-diff">
                    {showSpinner && !fileDiff && !diffErr && (
                      <div className="v3-tool-loading">
                        <span className="v3-spinner" />
                        <span>正在加载改动 Diff…</span>
                      </div>
                    )}
                    {diffErr && (
                      <div className="v3-tool-err-inline" role="alert" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span>{diffErr}</span>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            setDiffErr(null);
                            setDiffFilesByPath(null);
                            setDiffRetrySeq((n) => n + 1);
                          }}
                        >
                          重试加载
                        </button>
                      </div>
                    )}
                    {diffFilesByPath !== null && !fileDiff && !diffErr && (
                      <div className="v3-tool-cap-note mono">该文件在本轮快照中无文本差异（可能为二进制或已还原）</div>
                    )}
                    {fileDiff && (
                      <div className="v3-inline-diff">
                        <div className="v3-inline-diff-bar">
                          <span className="mono">{fileDiff.status || 'modified'}</span>
                          <button
                            type="button"
                            className={`cc-mini-btn${copiedPathState?.path === filePath ? (copiedPathState.ok ? ' is-ok' : ' is-fail') : ''}`}
                            onClick={async () => {
                              const ok = await copyTextToClipboard(formatDiffFileAsText(fileDiff));
                              if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                              setCopiedPathState({ path: filePath, ok });
                              copyTimerRef.current = window.setTimeout(() => {
                                setCopiedPathState((cur) => (cur?.path === filePath ? null : cur));
                                copyTimerRef.current = null;
                              }, ok ? 1500 : 2800);
                            }}
                          >
                            {copiedPathState?.path === filePath ? (
                              copiedPathState.ok ? (
                                <>
                                  <CheckIcon size={11} /> 已复制
                                </>
                              ) : (
                                <>
                                  <AlertCircleIcon size={11} /> 复制失败
                                </>
                              )
                            ) : (
                              <>
                                <CopyIcon size={11} /> 复制 Diff
                              </>
                            )}
                          </button>
                        </div>
                        <div className="v3-inline-diff-lines mono">
                          {cappedLines.map((ln, idx) => {
                            const kind =
                              ln.kind === 'add' || ln.kind === 'del' || ln.kind === 'hunk'
                                ? ln.kind
                                : 'ctx';
                            const sig = kind === 'add' ? '+' : kind === 'del' ? '−' : kind === 'hunk' ? '' : ' ';
                            return (
                              <div key={idx} className={`v3-inline-diff-line kind-${kind}`}>
                                {kind !== 'hunk' && <span className="v3-inline-diff-sig">{sig}</span>}
                                <span className="v3-inline-diff-txt">{ln.text}</span>
                              </div>
                            );
                          })}
                        </div>
                        {totalLines > MAX_INLINE_ROLLUP_LINES && (
                          <div className="v3-inline-diff-more">
                            {onOpenTurnDiff ? (
                              <button
                                type="button"
                                className="cc-mini-btn"
                                onClick={() => onOpenTurnDiff(checkpoint.turnSeq)}
                              >
                                已截断，仅显示前 {MAX_INLINE_ROLLUP_LINES} 行（共 {totalLines} 行），点击查看完整 Diff
                              </button>
                            ) : (
                              <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                                已截断，仅显示前 {MAX_INLINE_ROLLUP_LINES} 行（共 {totalLines} 行）
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {extraCount > 0 && (
            <button
              type="button"
              className="v3-turn-rollup-file v3-turn-rollup-more mono"
              onClick={() => {
                onToggleExpand?.();
                setShowAll(true);
              }}
            >
              +{extraCount} 更多文件
            </button>
          )}
          {showAll && files.length > 6 && (
            <button
              type="button"
              className="v3-turn-rollup-file v3-turn-rollup-more mono"
              onClick={() => setShowAll(false)}
            >
              收起部分文件
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export interface ErrorQuickFallbackOption {
  harness: HarnessKind;
  label: string;
  model: string;
  effort: string;
  remainingBadge?: string;
  onSwitchAndContinue: () => Promise<void>;
}

export interface FailedSessionContext {
  sessionId: string;
  role?: string | null;
  roleLabel?: string | null;
  harness: HarnessKind;
  channelId?: string | null;
  channelName?: string | null;
  model: string;
  effort: string;
  isAuxiliaryRole?: boolean;
}

export function ErrorRecoveryCard({
  text,
  failedSession,
  switchingStatusText,
  isSwitchingModel = false,
  onRetry,
  onSwitchModel,
  quickFallback,
}: {
  text: string;
  failedSession?: FailedSessionContext | null;
  switchingStatusText?: string | null;
  isSwitchingModel?: boolean;
  onRetry?: () => Promise<void>;
  onSwitchModel?: (anchorEl: HTMLButtonElement | null) => void;
  quickFallback?: ErrorQuickFallbackOption | null;
}) {
  const classified = useMemo(() => classifyTimelineError(text), [text]);
  const [detailOpen, setDetailOpen] = useState(false);
  const copyFeedback = useCopyFeedback(1600);
  const [retrying, setRetrying] = useState(false);
  const [switchingFallback, setSwitchingFallback] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const switchBtnRef = useRef<HTMLButtonElement | null>(null);

  const showQuickFallback =
    (classified.kind === 'rate_limit' || classified.kind === 'invalid_model') &&
    Boolean(quickFallback);
  const highlightModelSwitch =
    !showQuickFallback && (classified.kind === 'invalid_model' || classified.kind === 'rate_limit');
  const busyAny = switchingFallback || retrying || isSwitchingModel;
  const sourceLabel = failedSession
    ? `${failedSession.channelName || failedSession.harness}${failedSession.model ? ` / ${failedSession.model}` : ''}`
    : null;

  return (
    <div className="v3-error-card" role="alert">
      <div className="v3-error-card-head" style={{ flexWrap: 'wrap', rowGap: 4 }}>
        <span className="v3-error-card-icon" aria-hidden="true">
          <AlertCircleIcon size={15} />
        </span>
        {failedSession && (
          <span
            className="mono"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11.5,
              fontWeight: 600,
              padding: '1px 7px',
              borderRadius: 999,
              background: 'color-mix(in srgb, var(--danger, #c94a38) 12%, transparent)',
              color: 'var(--ink)',
            }}
          >
            {failedSession.roleLabel ? `${failedSession.roleLabel} · ` : ''}
            {sourceLabel}
          </span>
        )}
        <span className="v3-error-card-headline">{classified.headline}</span>
      </div>

      <div className="v3-error-card-actions">
        {showQuickFallback && quickFallback && (
          <button
            type="button"
            className="cc-mini-btn v3-error-primary-btn"
            disabled={busyAny}
            title={`切换至 ${quickFallback.label} (${quickFallback.model}) 并立即继续执行`}
            onClick={async () => {
              setSwitchingFallback(true);
              setActionError(null);
              try {
                await quickFallback.onSwitchAndContinue();
              } catch (err) {
                setActionError(formatUiError(err, `切换至 ${quickFallback.label} 失败，请重试`));
              } finally {
                setSwitchingFallback(false);
              }
            }}
          >
            {switchingFallback
              ? `切换至 ${quickFallback.label} 中…`
              : `切换至 ${quickFallback.label} 继续${quickFallback.remainingBadge ? `（${quickFallback.remainingBadge}）` : ''}`}
          </button>
        )}
        {onSwitchModel && (
          <button
            ref={switchBtnRef}
            type="button"
            className={`cc-mini-btn ${highlightModelSwitch ? 'v3-error-primary-btn' : ''}`}
            disabled={busyAny}
            onClick={() => {
              setActionError(null);
              onSwitchModel(switchBtnRef.current);
            }}
          >
            {isSwitchingModel
              ? '正在切换并重试…'
              : failedSession?.roleLabel && failedSession.isAuxiliaryRole
                ? `切换${failedSession.roleLabel}模型`
                : showQuickFallback
                  ? '切换其他模型'
                  : '切换模型'}
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            className={`cc-mini-btn ${!showQuickFallback && !highlightModelSwitch ? 'v3-error-primary-btn' : ''}`}
            disabled={busyAny}
            onClick={async () => {
              setRetrying(true);
              setActionError(null);
              try {
                await onRetry();
              } catch (err) {
                setActionError(formatUiError(err, '重试上一条失败，请检查宿主机状态'));
              } finally {
                setRetrying(false);
              }
            }}
          >
            <RefreshIcon size={11} />
            <span>
              {retrying
                ? '重试中…'
                : failedSession?.roleLabel && failedSession.isAuxiliaryRole
                  ? `重跑${failedSession.roleLabel}`
                  : '重试上一条'}
            </span>
          </button>
        )}
        <button
          type="button"
          className={`cc-mini-btn${copyFeedback.state === 'ok' ? ' is-ok' : copyFeedback.state === 'fail' ? ' is-fail' : ''}`}
          onClick={() => void copyFeedback.copy(text)}
        >
          {copyFeedback.state === 'ok' ? (
            <CheckIcon size={11} />
          ) : copyFeedback.state === 'fail' ? (
            <AlertCircleIcon size={11} />
          ) : (
            <CopyIcon size={11} />
          )}
          <span>
            {copyFeedback.state === 'ok'
              ? '已复制'
              : copyFeedback.state === 'fail'
                ? '复制失败'
                : '复制错误'}
          </span>
        </button>
        {classified.detail && (
          <button
            type="button"
            className="v3-error-detail-toggle"
            aria-expanded={detailOpen}
            onClick={() => setDetailOpen((v) => !v)}
          >
            <ChevronRightIcon size={11} className={`v3-chev-svg ${detailOpen ? 'open' : ''}`} />
            <span>{detailOpen ? '收起原始错误日志' : '查看原始错误日志'}</span>
          </button>
        )}
      </div>

      {switchingStatusText && (
        <div
          role="status"
          style={{
            marginTop: 6,
            fontSize: 12,
            color: 'var(--accent)',
            fontWeight: 500,
          }}
        >
          {switchingStatusText}
        </div>
      )}

      {actionError && (
        <div className="v3-tool-err-inline" role="alert" style={{ marginTop: 6 }}>
          {actionError}
        </div>
      )}

      {detailOpen && classified.detail && (
        <pre className="v3-error-card-pre mono">{classified.detail}</pre>
      )}
    </div>
  );
}
