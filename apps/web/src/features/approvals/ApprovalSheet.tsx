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

const APPROVAL_LOADING_DELAY_MS = 150;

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

type DisposalActionCopy = {
  shortLabel: string;
  scopeLabel: string;
  primaryLabel: string;
  loadingLabel: string;
};

const DISPOSAL_ACTION_COPY: Record<string, DisposalActionCopy> = {
  merge_push_deploy: {
    shortLabel: '提交、合并、推送并部署',
    scopeLabel: '提交变更 → 合并目标分支 → 推送远端 → 执行部署命令',
    primaryLabel: '批准并提交、合并、推送、部署',
    loadingLabel: '提交合并推送部署中…',
  },
  merge_and_push: {
    shortLabel: '提交、合并并推送',
    scopeLabel: '提交变更 → 合并目标分支 → 推送远端',
    primaryLabel: '批准并提交、合并、推送',
    loadingLabel: '提交合并推送中…',
  },
  merge: {
    shortLabel: '提交并合并',
    scopeLabel: '提交变更 → 合并目标分支',
    primaryLabel: '批准并提交合并',
    loadingLabel: '提交合并中…',
  },
  commit: {
    shortLabel: '提交变更',
    scopeLabel: '提交变更到当前分支',
    primaryLabel: '批准并提交',
    loadingLabel: '提交中…',
  },
  create_pr: {
    shortLabel: '创建 Pull Request',
    scopeLabel: '提交变更并创建 Pull Request（不直接合并）',
    primaryLabel: '批准并创建 PR',
    loadingLabel: '创建 PR 中…',
  },
  report_only: {
    shortLabel: '仅记录验收结论',
    scopeLabel: '仅记录验收结论并归档，不改动代码',
    primaryLabel: '批准并记录验收结论',
    loadingLabel: '记录中…',
  },
};

const DEFAULT_DISPOSAL_COPY: DisposalActionCopy = DISPOSAL_ACTION_COPY.merge_push_deploy!;
const DISPOSAL_ACTIONS = new Set([
  'merge_push_deploy',
  'merge_and_push',
  'merge',
  'commit',
  'create_pr',
  'report_only',
]);

function getDisposalActionCopy(action: string | null | undefined): DisposalActionCopy {
  if (action && DISPOSAL_ACTION_COPY[action]) return DISPOSAL_ACTION_COPY[action]!;
  return DEFAULT_DISPOSAL_COPY;
}

export interface AcceptanceReviewFinding {
  file: string | null;
  line: number | null;
  severity: string | null;
  detail: string;
}

export interface AcceptanceReviewContext {
  kind: 'disposal' | 'escalation';
  contractId: string | null;
  sourceTaskId: string | null;
  reviewerTaskId: string | null;
  roundNo: number | null;
  maxRounds: number | null;
  verdictSummary: string | null;
  disposalAction: string | null;
  commitMessage: string | null;
  deployCommand: string | null;
  prTitle: string | null;
  prBody: string | null;
  findings: AcceptanceReviewFinding[];
}

function readRawInputObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return null;
}

function readNonEmptyString(obj: Record<string, unknown> | null, key: string): string | null {
  const value = obj?.[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function readPositiveInteger(obj: Record<string, unknown> | null, key: string): number | null {
  const value = obj?.[key];
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return parsed > 0 ? parsed : null;
  }
  return null;
}

function parseAcceptanceFindings(raw: unknown): AcceptanceReviewFinding[] {
  if (!Array.isArray(raw)) return [];
  const findings: AcceptanceReviewFinding[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const detail = typeof record.detail === 'string' ? record.detail.trim() : '';
    const file = typeof record.file === 'string' && record.file.trim() ? record.file.trim() : null;
    const line = readPositiveInteger(record, 'line');
    const severity =
      typeof record.severity === 'string' && record.severity.trim()
        ? record.severity.trim()
        : null;
    if (!file && !detail) continue;
    findings.push({ file, line, severity, detail });
  }
  return findings;
}

export function deriveAcceptanceReviewContext(
  approval: ApprovalItem,
): AcceptanceReviewContext | null {
  const raw = readRawInputObject(approval.rawInputJson);
  const source = readNonEmptyString(raw, 'source');
  const isDisposal = approval.category === 'acceptance_disposal';
  const isEscalation =
    approval.category === 'acceptance_escalated' || source === 'mcp.acceptance_escalated';
  if (!isDisposal && !isEscalation) return null;

  const rawAction = readNonEmptyString(raw, 'disposalAction');
  const disposalAction = isDisposal
    ? rawAction && DISPOSAL_ACTIONS.has(rawAction)
      ? rawAction
      : 'merge_push_deploy'
    : null;
  const commandText = approval.commandText?.trim() ?? '';

  return {
    kind: isDisposal ? 'disposal' : 'escalation',
    contractId: readNonEmptyString(raw, 'contractId'),
    sourceTaskId: readNonEmptyString(raw, 'sourceTaskId'),
    reviewerTaskId: readNonEmptyString(raw, 'reviewerTaskId'),
    roundNo: readPositiveInteger(raw, 'roundNo'),
    maxRounds: readPositiveInteger(raw, 'maxRounds'),
    verdictSummary:
      readNonEmptyString(raw, 'verdictSummary') ??
      (isEscalation && commandText ? commandText : null),
    disposalAction,
    commitMessage: readNonEmptyString(raw, 'commitMessage'),
    deployCommand: readNonEmptyString(raw, 'deployCommand'),
    prTitle: readNonEmptyString(raw, 'prTitle'),
    prBody: readNonEmptyString(raw, 'prBody'),
    findings: parseAcceptanceFindings(raw?.findings ?? raw?.findingsJson),
  };
}

function findingSeverityTone(severity: string): 'red' | 'amber' | 'blue' | 'default' {
  switch (severity.toUpperCase()) {
    case 'P0':
      return 'red';
    case 'P1':
      return 'amber';
    case 'P2':
      return 'blue';
    default:
      return 'default';
  }
}

function getApprovalSheetHeading(approval: ApprovalItem): string {
  if (isQuestionApproval(approval)) return '回答 Agent 提问';
  const acceptance = deriveAcceptanceReviewContext(approval);
  if (acceptance) {
    if (acceptance.kind === 'escalation') {
      if (acceptance.roundNo !== null) {
        return `人工裁决：跨会话验收升级（第 ${acceptance.roundNo}/${acceptance.maxRounds ?? '?'} 轮）`;
      }
      return '人工裁决：跨会话验收升级';
    }
    return `确认验收处置：${getDisposalActionCopy(acceptance.disposalAction).shortLabel}`;
  }
  if (approval.category === 'optimization_review') return '确认自优化合入提案';
  return '确认高危操作';
}

function AcceptanceReviewPanel({
  context,
  onOpenFilePath,
}: {
  context: AcceptanceReviewContext;
  onOpenFilePath?: (filePath: string, line?: number) => void;
}) {
  const disposalCopy =
    context.kind === 'disposal' ? getDisposalActionCopy(context.disposalAction) : null;
  const roundLabel =
    context.roundNo !== null
      ? `第 ${context.roundNo}/${context.maxRounds ?? '?'} 轮`
      : null;

  return (
    <section
      aria-label={context.kind === 'disposal' ? '验收处置核对' : '跨会话验收人工裁决核对'}
      style={{
        display: 'grid',
        gap: 8,
        padding: '10px 12px',
        borderRadius: 8,
        border: '1px solid var(--hair)',
        background: 'var(--well, var(--sec-bg, var(--bg)))',
        minWidth: 0,
        maxWidth: '100%',
        fontSize: 12.5,
        color: 'var(--ink)',
      }}
    >
      {(roundLabel || context.contractId) && (
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '4px 12px',
            alignItems: 'center',
            fontSize: 12,
            minWidth: 0,
          }}
        >
          {roundLabel && (
            <span>
              验收轮次：<strong className="mono">{roundLabel}</strong>
            </span>
          )}
          {context.contractId && (
            <span style={{ color: 'var(--dim)' }}>
              契约：
              <code className="mono" style={{ overflowWrap: 'anywhere' }}>
                {context.contractId}
              </code>
            </span>
          )}
        </div>
      )}

      {(context.sourceTaskId || context.reviewerTaskId) && (
        <div style={{ display: 'grid', gap: 3, minWidth: 0 }}>
          {context.sourceTaskId && (
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 6,
                alignItems: 'baseline',
                minWidth: 0,
              }}
            >
              <span style={{ color: 'var(--dim)', flexShrink: 0 }}>实现任务</span>
              <code className="mono" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                {context.sourceTaskId}
              </code>
            </div>
          )}
          {context.reviewerTaskId && (
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 6,
                alignItems: 'baseline',
                minWidth: 0,
              }}
            >
              <span style={{ color: 'var(--dim)', flexShrink: 0 }}>独立验收任务</span>
              <code className="mono" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                {context.reviewerTaskId}
              </code>
            </div>
          )}
        </div>
      )}

      {context.verdictSummary && (
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 11.5, color: 'var(--dim)', marginBottom: 2 }}>
            {context.kind === 'disposal' ? '验收结论摘要' : '升级摘要与验收结论'}
          </div>
          <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
            {context.verdictSummary}
          </div>
        </div>
      )}

      {context.findings.length > 0 && (
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 11.5, color: 'var(--dim)', marginBottom: 4 }}>
            逐项问题与文件行号证据（{context.findings.length}）
          </div>
          <ol style={{ margin: 0, paddingLeft: 18, display: 'grid', gap: 6, minWidth: 0 }}>
            {context.findings.map((finding, index) => (
              <li
                key={index}
                style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}
              >
                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 6,
                    alignItems: 'center',
                    minWidth: 0,
                  }}
                >
                  {finding.severity && (
                    <Badge tone={findingSeverityTone(finding.severity)}>{finding.severity}</Badge>
                  )}
                  {finding.file ? (
                    onOpenFilePath ? (
                      <button
                        type="button"
                        className="cc-md-file-chip mono"
                        aria-label={`打开证据文件 ${finding.file}${finding.line !== null ? ` 第 ${finding.line} 行` : ''}`}
                        onClick={() => onOpenFilePath(finding.file!, finding.line ?? undefined)}
                        style={{ maxWidth: '100%', minWidth: 0 }}
                      >
                        <FileTextIcon size={11} /> {finding.file}
                        {finding.line !== null ? `:${finding.line}` : ''}
                      </button>
                    ) : (
                      <span className="cc-md-file-chip mono" style={{ maxWidth: '100%', minWidth: 0 }}>
                        <FileTextIcon size={11} /> {finding.file}
                        {finding.line !== null ? `:${finding.line}` : ''}
                      </span>
                    )
                  ) : finding.line !== null ? (
                    <span className="mono" style={{ color: 'var(--dim)', fontSize: 11 }}>
                      第 {finding.line} 行
                    </span>
                  ) : null}
                </div>
                {finding.detail && (
                  <div style={{ marginTop: 2, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                    {finding.detail}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}

      {context.kind === 'escalation' && context.findings.length === 0 && (
        <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>本次升级未附逐项问题清单</div>
      )}

      {context.kind === 'disposal' && disposalCopy && (
        <div data-testid="acceptance-disposal-scope" style={{ display: 'grid', gap: 5, minWidth: 0 }}>
          <div style={{ fontSize: 11.5, color: 'var(--dim)' }}>批准后的实际执行范围</div>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              gap: 6,
              alignItems: 'center',
              minWidth: 0,
            }}
          >
            <Badge tone="amber">{context.disposalAction}</Badge>
            <span style={{ overflowWrap: 'anywhere' }}>{disposalCopy.scopeLabel}</span>
          </div>
          {context.commitMessage && (
            <div style={{ minWidth: 0 }}>
              <span style={{ color: 'var(--dim)' }}>提交信息：</span>
              <span
                className="mono"
                style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
              >
                {context.commitMessage}
              </span>
            </div>
          )}
          {context.deployCommand ? (
            <div style={{ minWidth: 0 }}>
              <div style={{ color: 'var(--dim)', marginBottom: 2 }}>部署命令</div>
              <pre className="v3-approval-raw-pre mono" style={{ marginTop: 0 }}>
                {context.deployCommand}
              </pre>
            </div>
          ) : (
            context.disposalAction === 'merge_push_deploy' && (
              <div style={{ color: 'var(--dim)', fontSize: 11.5 }}>
                未随本审批指定部署命令（宿主机将按项目默认配置执行）
              </div>
            )
          )}
          {context.prTitle && (
            <div style={{ minWidth: 0 }}>
              <span style={{ color: 'var(--dim)' }}>PR 标题：</span>
              <span style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                {context.prTitle}
              </span>
            </div>
          )}
          {context.prBody && (
            <div style={{ minWidth: 0 }}>
              <div style={{ color: 'var(--dim)', marginBottom: 2 }}>PR 描述</div>
              <div
                style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word' }}
              >
                {context.prBody}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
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
  const [showLoadingDecision, setShowLoadingDecision] = useState<ApprovalDecisionKind | 'allow_upgrade' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [alreadyResolvedHint, setAlreadyResolvedHint] = useState(false);
  const decidingRef = useRef<string | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);
  const loadingTimerRef = useRef<number | null>(null);
  const inFlightRef = useRef(false);
  const cmdCopy = useCopyFeedback(1600);
  const rawCopy = useCopyFeedback(1600);
  const busy = activeDecision !== null;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  const clearLoadingTimer = () => {
    if (loadingTimerRef.current !== null) {
      window.clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }
  };

  // Reset local state if card instance is ever reused for a different approval ID without keying
  useEffect(() => {
    clearLoadingTimer();
    inFlightRef.current = false;
    decidingRef.current = null;
    setShowNote(false);
    setShowRawJson(false);
    setNote('');
    setEmptyNoteHint(false);
    setActiveDecision(null);
    setShowLoadingDecision(null);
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
      if (loadingTimerRef.current !== null) window.clearTimeout(loadingTimerRef.current);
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
    if (busy || inFlightRef.current || decidingRef.current === approval.id) return;
    if (decision === 'deny_with_note' && !note.trim()) {
      setEmptyNoteHint(true);
      noteInputRef.current?.focus();
      return;
    }
    const approvalId = approval.id;
    const noteSnapshot = decision === 'deny_with_note' ? note.trim() : undefined;
    inFlightRef.current = true;
    decidingRef.current = approvalId;
    setActiveDecision(decision);
    setShowLoadingDecision(null);
    clearLoadingTimer();
    loadingTimerRef.current = window.setTimeout(() => {
      loadingTimerRef.current = null;
      if (inFlightRef.current && decidingRef.current === approvalId) {
        setShowLoadingDecision(decision);
      }
    }, APPROVAL_LOADING_DELAY_MS);
    setError(null);
    setAlreadyResolvedHint(false);
    setEmptyNoteHint(false);
    try {
      await onDecide(approvalId, decision, noteSnapshot);
      if (decidingRef.current !== approvalId) return;
      setShowNote(false);
      setNote('');
    } catch (err) {
      if (decidingRef.current !== approvalId) return;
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
      if (decidingRef.current === approvalId) {
        clearLoadingTimer();
        inFlightRef.current = false;
        decidingRef.current = null;
        setShowLoadingDecision(null);
        setActiveDecision(null);
      }
    }
  }

  async function actAllowAndUpgrade() {
    if (!onAllowAndUpgradeFullAuto || busy || inFlightRef.current || decidingRef.current === approval.id) return;
    const approvalId = approval.id;
    inFlightRef.current = true;
    decidingRef.current = approvalId;
    setActiveDecision('allow_upgrade');
    setShowLoadingDecision(null);
    clearLoadingTimer();
    loadingTimerRef.current = window.setTimeout(() => {
      loadingTimerRef.current = null;
      if (inFlightRef.current && decidingRef.current === approvalId) {
        setShowLoadingDecision('allow_upgrade');
      }
    }, APPROVAL_LOADING_DELAY_MS);
    setError(null);
    setAlreadyResolvedHint(false);
    setEmptyNoteHint(false);
    try {
      await onAllowAndUpgradeFullAuto(approval);
      if (decidingRef.current !== approvalId) return;
      setShowNote(false);
      setNote('');
    } catch (err) {
      if (decidingRef.current !== approvalId) return;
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
      if (decidingRef.current === approvalId) {
        clearLoadingTimer();
        inFlightRef.current = false;
        decidingRef.current = null;
        setShowLoadingDecision(null);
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
  const isOptimizationReview = approval.category === 'optimization_review';
  const acceptanceContext = deriveAcceptanceReviewContext(approval);
  const isAcceptanceDisposal = acceptanceContext?.kind === 'disposal';
  const isAcceptanceEscalation = acceptanceContext?.kind === 'escalation';
  const disposalCopy =
    acceptanceContext?.kind === 'disposal'
      ? getDisposalActionCopy(acceptanceContext.disposalAction)
      : null;
  const resolution = classifyApprovalResolution({
    status: approval.status,
    decisionNote: approval.decisionNote,
    category: acceptanceContext ? undefined : approval.category,
  });
  const displayApprovalLabel = (() => {
    if (!acceptanceContext) return resolution.approvalLabel;
    if (resolution.isSystemInvalidationOrRemote) return resolution.approvalLabel;
    if (acceptanceContext.kind === 'disposal') {
      if (resolution.kind === 'pending' || resolution.kind === 'readonly_pending') {
        return '待确认验收处置';
      }
      if (resolution.kind === 'allowed') return '已批准验收处置';
      if (resolution.kind === 'denied') return '已驳回验收处置';
      return resolution.approvalLabel;
    }
    if (resolution.kind === 'pending' || resolution.kind === 'readonly_pending') {
      return '待人工裁决';
    }
    if (resolution.kind === 'allowed') return '已裁决：继续推进';
    if (resolution.kind === 'denied') return '已裁决：驳回';
    return resolution.approvalLabel;
  })();
  const primaryLabel = disposalCopy
    ? disposalCopy.primaryLabel
    : isAcceptanceEscalation
      ? '批准继续推进'
      : isOptimizationReview
        ? '批准合入'
        : '允许本次';
  const primaryLoadingLabel = disposalCopy
    ? disposalCopy.loadingLabel
    : isAcceptanceEscalation
      ? '提交裁决中…'
      : isOptimizationReview
        ? '合入中…'
        : '允许中…';
  const denyLabel = disposalCopy
    ? '驳回并取消处置'
    : isAcceptanceEscalation
      ? '驳回并取消'
      : isOptimizationReview
        ? '驳回丢弃'
        : '拒绝';
  const denyLoadingLabel =
    acceptanceContext || isOptimizationReview ? '驳回中…' : '拒绝中…';
  const denyNoteToggleLabel = showNote
    ? '收起说明'
    : isAcceptanceEscalation
      ? '附说明返工'
      : isOptimizationReview || isAcceptanceDisposal
        ? '附说明驳回'
        : '附说明拒绝';
  const denyNoteAriaLabel = isAcceptanceEscalation
    ? '返工指示'
    : isOptimizationReview || isAcceptanceDisposal
      ? '驳回原因'
      : '拒绝原因';
  const denyNotePlaceholder = isAcceptanceEscalation
    ? '输入返工与纠偏指示（将发送给实现任务进入下一轮）…'
    : isAcceptanceDisposal
      ? '输入驳回原因（将取消本次验收处置，并记录在验收契约中）…'
      : isOptimizationReview
        ? '输入驳回原因（将记录到黑名单并反哺自进化记忆）…'
        : isFinePointerDevice()
          ? `输入拒绝原因，将作为指令反馈给 Agent（${formatShortcutForOs('⌘⏎')} 发送）…`
          : '输入拒绝原因，点击右侧按钮发送…';
  const denyNoteSubmitLabel = isAcceptanceEscalation
    ? '发送返工指示'
    : isOptimizationReview || isAcceptanceDisposal
      ? '发送驳回'
      : '发送拒绝';
  const emptyNoteHintLabel = isAcceptanceEscalation
    ? '请先填写返工指示，或直接点击「驳回并取消」'
    : isAcceptanceDisposal
      ? '请先填写驳回原因，或直接点击「驳回并取消处置」'
      : isOptimizationReview
        ? '请先填写驳回原因，或直接点击「驳回丢弃」'
        : '请先填写拒绝原因，或直接点击「拒绝」';
  const hasAcceptanceScopeInRaw = Boolean(
    acceptanceContext &&
      (acceptanceContext.commitMessage ||
        acceptanceContext.deployCommand ||
        acceptanceContext.prTitle ||
        acceptanceContext.prBody),
  );
  const showGenericCommandBlock =
    Boolean(cmdOrFile) && (!acceptanceContext || (isAcceptanceDisposal && !hasAcceptanceScopeInRaw));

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
          {displayApprovalLabel}
        </Badge>
      </div>

      {disposal && approval.status === 'pending' && (
        <div className="v3-approval-note-display">
          <div>{disposal.denialEffect}</div>
        </div>
      )}

      {approval.filePath && (
        <div style={{ marginBottom: 6 }}>
          {onOpenFilePath ? (
            <button
              type="button"
              className="cc-md-file-chip mono"
              disabled={busy}
              onClick={() => {
                if (!busy && !inFlightRef.current) onOpenFilePath(approval.filePath!);
              }}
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

      {acceptanceContext && (
        <AcceptanceReviewPanel context={acceptanceContext} onOpenFilePath={onOpenFilePath} />
      )}

      {showGenericCommandBlock && cmdOrFile && (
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
                loading={showLoadingDecision === 'deny'}
                loadingLabel={denyLoadingLabel}
                disabled={busy}
                onClick={() => void act('deny')}
              >
                {denyLabel}
              </Button>
              <Button
                data-approval-note-toggle="true"
                type="button"
                size="sm"
                aria-expanded={showNote}
                disabled={busy}
                onClick={() => {
                  if (busy || inFlightRef.current) return;
                  if (showNote) {
                    setShowNote(false);
                    setEmptyNoteHint(false);
                  } else {
                    flushSync(() => setShowNote(true));
                    noteInputRef.current?.focus();
                  }
                }}
              >
                {denyNoteToggleLabel}
                {showKeycaps && !showNote && <span className="v3-kbd">E</span>}
              </Button>
            </div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {!isOptimizationReview &&
                !acceptanceContext &&
                !hasQuestions &&
                Boolean(onAllowAndUpgradeFullAuto) &&
                canUpgradeToFullAuto && (
                  <Button
                    type="button"
                    variant="default"
                    size="sm"
                    loading={showLoadingDecision === 'allow_upgrade'}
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
                loading={showLoadingDecision === 'allow_once'}
                loadingLabel={primaryLoadingLabel}
                disabled={busy}
                onClick={() => void act('allow_once')}
              >
                {primaryLabel}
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
                  aria-label={denyNoteAriaLabel}
                  value={note}
                  disabled={busy}
                  onChange={(e) => {
                    if (busy || inFlightRef.current) return;
                    setNote(e.target.value);
                    if (emptyNoteHint && e.target.value.trim()) setEmptyNoteHint(false);
                  }}
                  placeholder={denyNotePlaceholder}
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
                  loading={showLoadingDecision === 'deny_with_note'}
                  loadingLabel="发送中…"
                  disabled={busy || !note.trim()}
                  onClick={() => void act('deny_with_note')}
                >
                  {denyNoteSubmitLabel}
                </Button>
              </div>
              {emptyNoteHint && <FieldHint tone="warn">{emptyNoteHintLabel}</FieldHint>}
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
            {getApprovalSheetHeading(approval)}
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
