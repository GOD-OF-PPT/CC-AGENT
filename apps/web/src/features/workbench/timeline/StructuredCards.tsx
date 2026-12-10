import type { GitDiffFile, ToolTodoItem } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  FilePenIcon,
  FileTextIcon,
  RefreshIcon,
} from '../../../components/ui/icons';
import { MarkdownContent } from '../../../components/ui/MarkdownContent';
import { Button } from '../../../components/ui/primitives';
import { tasksApi, type ThreadCheckpointItem } from '../../../lib/api';
import { copyTextToClipboard } from '../../../lib/mobileTouch';
import type { InteractiveQuestionItem } from './structuredTools';
import { classifyTimelineError } from './timelineFormat';

export interface StructuredQuestionAnswerPayload {
  answers: Record<string, string>;
  answersById: Record<string, string[]>;
  answersByIndex: Array<{ index: number; header?: string; question: string; answers: string[] }>;
  summary: string;
}

const RECOMMENDED_OPT_RE = /(?:建议|推荐|默认|recommended|default)/i;

function parseResolvedNoteSummary(note?: string | null): string | null {
  if (!note || !note.trim()) return null;
  const trimmed = note.trim();
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj.summary === 'string' && obj.summary.trim()) {
        return obj.summary.trim();
      }
      if (obj.answers && typeof obj.answers === 'object') {
        const entries = Object.entries(obj.answers as Record<string, unknown>)
          .map(([k, v]) => `- ${k}: ${String(v ?? '')}`)
          .filter(Boolean);
        if (entries.length > 0) return entries.join('\n');
      }
    } catch {
      // fall through to plain text
    }
  }
  return trimmed;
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
  forceExpand = false,
  onOpenFilePath,
  onZoomImage,
  onRunCommandInTerminal,
  onSendDirect,
  onQuoteText,
}: {
  blockId: string;
  planMarkdown: string;
  isTaskMode: boolean;
  forceExpand?: boolean;
  onOpenFilePath: (filePath: string, line?: number) => void;
  onZoomImage: (src: string, alt?: string) => void;
  onRunCommandInTerminal?: (command: string) => void;
  onSendDirect?: (text: string) => Promise<void>;
  onQuoteText?: (snippet: string, blockId?: string) => void;
}) {
  const title = extractPlanTitle(planMarkdown);
  const lineCount = planMarkdown.split('\n').length;
  const shouldFold = lineCount > 20 || planMarkdown.length > 900;
  const [expanded, setExpanded] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [sending, setSending] = useState(false);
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
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      // ignore download errors in headless environments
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
            className="cc-mini-btn"
            onClick={async () => {
              const ok = await copyTextToClipboard(planMarkdown);
              setCopyState(ok ? 'ok' : 'fail');
              window.setTimeout(() => setCopyState('idle'), 1500);
            }}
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
              onClick={() => onQuoteText(planMarkdown.slice(0, 600), blockId)}
            >
              提修改意见
            </button>
          )}
          {isTaskMode && onSendDirect && (
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={sending}
              onClick={async () => {
                setSending(true);
                try {
                  await onSendDirect('请按上述计划开始实施。');
                } finally {
                  setSending(false);
                }
              }}
            >
              {sending ? '发送中…' : '按此计划执行'}
            </Button>
          )}
        </div>
      </div>

      <div
        data-msg-body={blockId}
        className={`v3-plan-body ${isCollapsed ? 'is-collapsed' : ''}`}
      >
        <MarkdownContent
          text={planMarkdown}
          onOpenFilePath={onOpenFilePath}
          onZoomImage={onZoomImage}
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
  questions,
  interactive,
  forceExpand = false,
  disabledReason,
  resolvedNote,
  onSendDirect,
  onSubmitStructured,
  onSkip,
}: {
  questions: InteractiveQuestionItem[];
  interactive: boolean;
  forceExpand?: boolean;
  disabledReason?: string;
  resolvedNote?: string | null;
  onSendDirect?: (text: string) => Promise<void>;
  onSubmitStructured?: (
    payload: StructuredQuestionAnswerPayload,
    summaryText: string,
  ) => Promise<void>;
  onSkip?: () => Promise<void>;
}) {
  const [selectedByIdx, setSelectedByIdx] = useState<Record<number, string[]>>({});
  const [customByIdx, setCustomByIdx] = useState<Record<number, string>>({});
  const [activeQ, setActiveQ] = useState(0);
  const [submitted, setSubmitted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const advanceTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
      }
    };
  }, []);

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
  const resolvedSummary = useMemo(() => parseResolvedNoteSummary(resolvedNote), [resolvedNote]);

  const isAnswered = !interactive || submitted;
  const showReceiptBody = forceExpand || receiptOpen;

  if (isAnswered) {
    return (
      <div className="v3-question-receipt">
        <button
          type="button"
          className="v3-approval-receipt-head"
          onClick={() => setReceiptOpen((v) => !v)}
          aria-expanded={showReceiptBody}
        >
          <ChevronRightIcon size={11} className={`v3-chev-svg ${showReceiptBody ? 'open' : ''}`} />
          <span className="v3-approval-receipt-status ok">✓ 已回答</span>
          <span className="v3-approval-receipt-title">
            {questions[0]?.header ? `${questions[0].header} · ` : ''}
            {questions[0]?.question}
            {questions.length > 1 ? `（共 ${questions.length} 题）` : ''}
          </span>
        </button>
        {showReceiptBody && (
          <div className="v3-question-receipt-body">
            {resolvedSummary && (
              <pre
                className="cc-code-block"
                style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 11.5 }}
              >
                {resolvedSummary}
              </pre>
            )}
            {questions.map((q, qi) => (
              <div key={qi} className="v3-question-receipt-item">
                <strong>
                  {qi + 1}. {q.question}
                </strong>
                {q.options.length > 0 && (
                  <span className="v3-question-receipt-opts">
                    选项：{q.options.map((o) => o.label).join(' / ')}
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  function toggleOption(qIdx: number, label: string, multiSelect: boolean) {
    setActiveQ(qIdx);
    setSelectedByIdx((prev) => {
      const cur = prev[qIdx] ?? [];
      if (multiSelect) {
        const next = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
        return { ...prev, [qIdx]: next };
      }
      return { ...prev, [qIdx]: [label] };
    });

    if (!multiSelect && qIdx < questions.length - 1) {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
      }
      advanceTimerRef.current = window.setTimeout(() => {
        setActiveQ(qIdx + 1);
      }, 200);
    }
  }

  function applyRecommendedOptions() {
    setSelectedByIdx((prev) => {
      const next = { ...prev };
      for (const [qiStr, label] of Object.entries(recommendedByIdx)) {
        next[Number(qiStr)] = [label];
      }
      return next;
    });
  }

  function buildAnswerPayload(): StructuredQuestionAnswerPayload {
    const answers: Record<string, string> = {};
    const answersById: Record<string, string[]> = {};
    const answersByIndex: Array<{
      index: number;
      header?: string;
      question: string;
      answers: string[];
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
        ...(q.header ? { header: q.header } : {}),
        question: q.question,
        answers: chosen,
      });
      const ans = chosen.length > 0 ? chosen.join('、') : '（未选择）';
      const prefix = q.header ? `[${q.header}] ` : '';
      return `- ${prefix}${q.question}: ${ans}`;
    });

    const summary = `针对你的提问，我的回答：\n${lines.join('\n')}`;
    return { answers, answersById, answersByIndex, summary };
  }

  const answeredCount = questions.reduce((acc, _, qi) => {
    const chosen = selectedByIdx[qi] ?? [];
    const custom = (customByIdx[qi] ?? '').trim();
    return acc + (chosen.length > 0 || custom.length > 0 ? 1 : 0);
  }, 0);
  const hasAnyAnswer = answeredCount > 0;
  const canSubmit = Boolean(onSubmitStructured || onSendDirect) && !disabledReason;

  async function handleSubmit() {
    if (!canSubmit || !hasAnyAnswer) return;
    const payload = buildAnswerPayload();
    setSubmitting(true);
    try {
      if (onSubmitStructured) {
        await onSubmitStructured(payload, payload.summary);
      } else if (onSendDirect) {
        await onSendDirect(payload.summary);
      }
      setSubmitted(true);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSkip() {
    if (!onSkip || submitting) return;
    setSubmitting(true);
    try {
      await onSkip();
      setSubmitted(true);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="v3-struct-card v3-question-card"
      role="region"
      aria-label="需要你确认的问题"
      tabIndex={0}
      onKeyDown={(e) => {
        if (
          e.target instanceof HTMLTextAreaElement ||
          (e.target instanceof HTMLInputElement &&
            e.target.type !== 'radio' &&
            e.target.type !== 'checkbox')
        ) {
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
          <span aria-hidden="true">?</span> Agent 提问（共 {questions.length} 题）
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {recommendedCount > 0 && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={applyRecommendedOptions}
              title={`为 ${recommendedCount} 道含建议项的问题一键填入推荐答案`}
            >
              一键选建议项（{recommendedCount}）
            </button>
          )}
          <span className="v3-struct-card-meta mono v3-kbd-only">可按数字键 1–9 快选</span>
        </div>
      </div>

      <div className="v3-question-list">
        {questions.map((q, qi) => {
          const chosen = selectedByIdx[qi] ?? [];
          const isMulti = Boolean(q.multiSelect);
          const isCurrent = qi === activeQ;
          return (
            <div
              key={qi}
              className={`v3-question-item ${isCurrent ? 'is-active' : ''}`}
              onClick={() => setActiveQ(qi)}
            >
              <div className="v3-question-prompt">
                {q.header && <span className="v3-question-header-tag">{q.header}</span>}
                <span>
                  {questions.length > 1 ? `${qi + 1}. ` : ''}
                  {q.question}
                </span>
                {isMulti && <span className="v3-question-multi-hint">（可多选）</span>}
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
                          name={`q-${qi}`}
                          checked={checked}
                          onChange={() => toggleOption(qi, opt.label, isMulti)}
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

              <input
                type="text"
                className="v3-question-other-input"
                value={customByIdx[qi] ?? ''}
                placeholder="其他（自定义补充回答）…"
                onFocus={() => setActiveQ(qi)}
                onChange={(e) =>
                  setCustomByIdx((prev) => ({
                    ...prev,
                    [qi]: e.target.value,
                  }))
                }
              />
            </div>
          );
        })}
      </div>

      <div
        className="v3-question-footer"
        style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
      >
        <span className="v3-struct-card-meta mono">
          {disabledReason || `已答 ${answeredCount} / ${questions.length} 题`}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {onSkip && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={submitting}
              onClick={() => void handleSkip()}
            >
              跳过提问
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={submitting || !hasAnyAnswer || !canSubmit}
            onClick={() => void handleSubmit()}
          >
            {submitting ? '发送中…' : '提交回答'}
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
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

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
          setDiffErr(err instanceof Error ? err.message : '加载本轮 Diff 失败');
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
  }, [hasAnyExpanded, taskId, checkpoint.turnSeq, diffFilesByPath, diffLoading]);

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
                    {diffErr && <div className="v3-tool-err-inline">{diffErr}</div>}
                    {diffFilesByPath !== null && !fileDiff && !diffErr && (
                      <div className="v3-tool-cap-note mono">该文件在本轮快照中无文本差异（可能为二进制或已还原）</div>
                    )}
                    {fileDiff && (
                      <div className="v3-inline-diff">
                        <div className="v3-inline-diff-bar">
                          <span className="mono">{fileDiff.status || 'modified'}</span>
                          <button
                            type="button"
                            className="cc-mini-btn"
                            onClick={async () => {
                              const ok = await copyTextToClipboard(formatDiffFileAsText(fileDiff));
                              if (ok) {
                                setCopiedPath(filePath);
                                window.setTimeout(() => setCopiedPath((cur) => (cur === filePath ? null : cur)), 1400);
                              }
                            }}
                          >
                            {copiedPath === filePath ? (
                              <>
                                <CheckIcon size={11} /> 已复制
                              </>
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
                        {totalLines > MAX_INLINE_ROLLUP_LINES && onOpenTurnDiff && (
                          <div className="v3-inline-diff-more">
                            <button
                              type="button"
                              className="cc-mini-btn"
                              onClick={() => onOpenTurnDiff(checkpoint.turnSeq)}
                            >
                              共 {totalLines} 行，在右侧查看完整 Diff
                            </button>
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

export function ErrorRecoveryCard({
  text,
  onRetry,
  onSwitchModel,
}: {
  text: string;
  onRetry?: () => Promise<void>;
  onSwitchModel?: () => void;
}) {
  const classified = useMemo(() => classifyTimelineError(text), [text]);
  const [detailOpen, setDetailOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [retrying, setRetrying] = useState(false);

  const highlightModelSwitch =
    classified.kind === 'invalid_model' || classified.kind === 'rate_limit';

  return (
    <div className="v3-error-card" role="alert">
      <div className="v3-error-card-head">
        <span className="v3-error-card-icon" aria-hidden="true">
          <AlertCircleIcon size={15} />
        </span>
        <span className="v3-error-card-headline">{classified.headline}</span>
      </div>

      <div className="v3-error-card-actions">
        {onSwitchModel && (
          <button
            type="button"
            className={`cc-mini-btn ${highlightModelSwitch ? 'v3-error-primary-btn' : ''}`}
            onClick={onSwitchModel}
          >
            切换模型
          </button>
        )}
        {onRetry && (
          <button
            type="button"
            className={`cc-mini-btn ${!highlightModelSwitch ? 'v3-error-primary-btn' : ''}`}
            disabled={retrying}
            onClick={async () => {
              setRetrying(true);
              try {
                await onRetry();
              } finally {
                setRetrying(false);
              }
            }}
          >
            <RefreshIcon size={11} />
            <span>{retrying ? '重试中…' : '重试上一条'}</span>
          </button>
        )}
        <button
          type="button"
          className="cc-mini-btn"
          onClick={async () => {
            const ok = await copyTextToClipboard(text);
            if (ok) {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1400);
            }
          }}
        >
          {copied ? <CheckIcon size={11} /> : <CopyIcon size={11} />}
          <span>{copied ? '已复制' : '复制错误'}</span>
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

      {detailOpen && classified.detail && (
        <pre className="v3-error-card-pre mono">{classified.detail}</pre>
      )}
    </div>
  );
}
