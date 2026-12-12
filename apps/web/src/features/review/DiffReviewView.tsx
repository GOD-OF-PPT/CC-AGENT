import type { GitDiffFile } from '@cc-agent/protocol';
import { useEffect, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react';
import { tasksApi, type DiffCommentItem, type TaskItem } from '../../lib/api';
import { CloseIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card } from '../../components/ui/primitives';
import { ConfirmModal, useConfirmArm } from '../../components/ui/ConfirmArm';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
} from '../../lib/mobileTouch';

interface DiffReviewViewProps {
  task: TaskItem;
  comments: DiffCommentItem[];
  onRefresh: () => Promise<void>;
  onBack?: () => void;
}

export function DiffReviewView({ task, comments, onRefresh, onBack }: DiffReviewViewProps) {
  const [files, setFiles] = useState<GitDiffFile[]>([]);
  const [totals, setTotals] = useState({ add: 0, del: 0 });
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [mode, setMode] = useState<'unified' | 'split'>('unified');
  const [draftLine, setDraftLine] = useState<{ filePath: string; lineNumber: number; side: 'old' | 'new' } | null>(null);
  const [draftText, setDraftText] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prDraftOpen, setPrDraftOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [discardModalOpen, setDiscardModalOpen] = useState(false);
  const mergeConfirm = useConfirmArm(3500);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const draftCardRef = useRef<HTMLDivElement | null>(null);
  const prBackdropRef = useRef<HTMLDivElement | null>(null);
  const prCardRef = useRef<HTMLDivElement | null>(null);

  useBackDismiss(prDraftOpen, () => setPrDraftOpen(false), 'diff-pr-modal');

  useEffect(() => {
    if (!prDraftOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        setPrDraftOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    const cleanups: Array<() => void> = [];
    if (prBackdropRef.current) cleanups.push(attachBackdropTouchLock(prBackdropRef.current));
    if (prCardRef.current) {
      cleanups.push(attachTouchScrollGuard(prCardRef.current, { allowSelfVerticalScroll: true }));
    }
    return () => {
      window.removeEventListener('keydown', onKey);
      for (const fn of cleanups) fn();
    };
  }, [prDraftOpen, busy]);

  useEffect(() => {
    if (!draftLine) return;
    const id = window.requestAnimationFrame(() => {
      draftCardRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(id);
  }, [draftLine]);

  useEffect(() => {
    return () => {
      if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    };
  }, []);

  async function loadDiff() {
    setLoading(true);
    setError(null);
    try {
      const res = await tasksApi.diff(task.id);
      setFiles(res.files ?? []);
      setTotals({ add: res.totalAdditions ?? 0, del: res.totalDeletions ?? 0 });
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法加载 Diff');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadDiff();
  }, [task.id]);

  const activeFile = files[selectedIdx] ?? null;
  const unsentCount = comments.filter((c) => !c.sentToAgent).length;

  async function handleSaveComment() {
    if (!draftLine || !draftText.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await tasksApi.addComment(task.id, {
        filePath: draftLine.filePath,
        lineNumber: draftLine.lineNumber,
        side: draftLine.side,
        body: draftText.trim(),
      });
      setDraftLine(null);
      setDraftText('');
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '添加评论失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleSendComments() {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await tasksApi.sendComments(task.id);
      setNotice(`已打包 ${res.sentCount} 条行内评论发回 ${task.harness} 继续修改`);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '发送评论失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenPrDraft() {
    setBusy(true);
    setError(null);
    try {
      const draft = await tasksApi.draftPr(task.id);
      setPrTitle(draft.title);
      setPrBody(draft.body);
      setPrDraftOpen(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : '生成 PR 草稿失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePr() {
    if (!prTitle.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await tasksApi.createPr(task.id, {
        title: prTitle.trim(),
        body: prBody,
      });
      setPrDraftOpen(false);
      setNotice(`已推送分支并创建 PR #${res.number}：${res.url}`);
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '推送并创建 PR 失败');
    } finally {
      setBusy(false);
    }
  }

  async function handleFinish(action: 'merge' | 'discard' | 'commit') {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.finish(task.id, action);
      setNotice(
        action === 'merge'
          ? `已合并 ${task.branchName} 到 ${task.baseBranch} 并清理 worktree`
          : action === 'discard'
            ? '已丢弃变更并清理 worktree'
            : '已提交 worktree 变更',
      );
      await onRefresh();
      await loadDiff();
    } catch (err) {
      setError(err instanceof Error ? err.message : '收尾操作失败');
    } finally {
      setBusy(false);
    }
  }

  function startLongPress(
    e: ReactTouchEvent,
    filePath: string,
    lineNumber: number,
    side: 'old' | 'new',
  ) {
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    const t = e.touches[0];
    longPressOriginRef.current = t ? { x: t.clientX, y: t.clientY } : null;
    longPressTimerRef.current = window.setTimeout(() => {
      longPressTimerRef.current = null;
      try {
        navigator.vibrate?.(10);
      } catch {
        // ignore
      }
      setDraftLine({ filePath, lineNumber, side });
    }, 340);
  }

  function handleLongPressMove(e: ReactTouchEvent) {
    if (!longPressTimerRef.current || !longPressOriginRef.current) return;
    const t = e.touches[0];
    if (!t) return;
    const dx = t.clientX - longPressOriginRef.current.x;
    const dy = t.clientY - longPressOriginRef.current.y;
    if (Math.hypot(dx, dy) > 12) {
      cancelLongPress();
    }
  }

  function cancelLongPress() {
    longPressOriginRef.current = null;
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }

  function renderInlineDraftCard() {
    if (!draftLine) return null;
    return (
      <div ref={draftCardRef} className="cc-comment-card v3-inline-draft-card" style={{ margin: '6px 8px' }}>
        <div style={{ fontSize: 12, color: 'var(--blue)', marginBottom: 6 }} className="mono">
          添加行内评论：{draftLine.filePath}:{draftLine.lineNumber} ({draftLine.side === 'old' ? '旧' : '新'})
        </div>
        <textarea
          className="cc-input"
          style={{ height: 68, padding: 8, resize: 'vertical' }}
          value={draftText}
          onChange={(e) => setDraftText(e.target.value)}
          placeholder="输入审查意见，稍后可一键打包发回当前 Agent 修改…"
        />
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <Button type="button" variant="primary" size="sm" disabled={busy || !draftText.trim()} onClick={handleSaveComment}>
            保存评论
          </Button>
          <Button type="button" size="sm" onClick={() => setDraftLine(null)}>
            取消
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ minWidth: 0, flex: '1 1 200px' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
            {onBack && (
              <Button type="button" size="sm" onClick={onBack}>
                ← 返回工作台
              </Button>
            )}
            <strong style={{ color: 'var(--ink)', fontSize: 16, overflowWrap: 'anywhere' }}>Diff 审查：{task.title}</strong>
          </div>
          <div style={{ fontSize: 12, color: 'var(--dim)', marginTop: 3 }} className="mono">
            {task.branchName || 'main'} → {task.baseBranch} · {files.length} 个文件 ·{' '}
            <span style={{ color: 'var(--green)' }}>+{totals.add}</span>{' '}
            <span style={{ color: 'var(--red)' }}>-{totals.del}</span> · {unsentCount} 条待发回评论
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <div className="cc-segment">
            <button
              type="button"
              className={mode === 'unified' ? 'active' : ''}
              onClick={() => setMode('unified')}
            >
              统一
            </button>
            <button
              type="button"
              className={mode === 'split' ? 'active' : ''}
              onClick={() => setMode('split')}
            >
              分栏
            </button>
          </div>
          <Button type="button" size="sm" onClick={loadDiff}>
            刷新 Diff
          </Button>
        </div>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {loading ? (
        <Card>
          <div style={{ color: 'var(--dim)' }}>正在计算 worktree Diff…</div>
        </Card>
      ) : files.length === 0 ? (
        <Card title="当前 worktree 无未合并变更">
          <p style={{ margin: 0, color: 'var(--dim)' }}>Agent 修改代码后将自动显示在此处（支持桌面点击与移动端长按 340ms 行内评论）。</p>
        </Card>
      ) : (
        <div className="cc-review-grid">
          <Card title={`变更文件 (${files.length})`} className="cc-review-tree">
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 }}>
              {files.map((f, idx) => (
                <button
                  key={f.path}
                  type="button"
                  className={`cc-nav-item ${idx === selectedIdx ? 'active' : ''}`}
                  onClick={() => setSelectedIdx(idx)}
                  style={{ justifyContent: 'space-between', minWidth: 0 }}
                >
                  <span className="mono" style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
                    {f.path}
                  </span>
                  <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                    <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                    <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                  </span>
                </button>
              ))}
            </div>
          </Card>

          <Card
            title={activeFile ? activeFile.path : ''}
            subtitle="点击 + 评论（移动端长按任意代码行 340ms 添加行内评论）"
            action={activeFile ? <Badge>{activeFile.status}</Badge> : null}
          >
            {activeFile && (
              <div
                className="cc-diff-table"
                style={
                  mode === 'split'
                    ? {
                        display: 'grid',
                        gridTemplateColumns: 'repeat(2, minmax(260px, 1fr))',
                        gap: 1,
                        background: 'var(--hair)',
                        overflowX: 'auto',
                      }
                    : undefined
                }
              >
                {mode === 'split' ? (
                  <>
                    <div style={{ minWidth: 0 }}>
                      {activeFile.lines
                        .filter((l) => l.kind !== 'add')
                        .map((line, i) => {
                          const isDraftHere =
                            draftLine &&
                            draftLine.filePath === activeFile.path &&
                            draftLine.side === 'old' &&
                            draftLine.lineNumber === line.oldLine;
                          return (
                            <div key={`l-${i}`}>
                              <div
                                className={`cc-diff-row ${line.kind}`}
                                onTouchStart={(e) =>
                                  line.oldLine > 0 && startLongPress(e, activeFile.path, line.oldLine, 'old')
                                }
                                onTouchMove={handleLongPressMove}
                                onTouchEnd={cancelLongPress}
                                onTouchCancel={cancelLongPress}
                                onContextMenu={(e) => {
                                  if (!isFinePointerDevice()) e.preventDefault();
                                }}
                              >
                                <span className="cc-diff-ln">{line.oldLine || ''}</span>
                                <span className="cc-diff-sig">{line.kind === 'del' ? '−' : ' '}</span>
                                <span className="cc-diff-code">{line.text}</span>
                                {line.oldLine > 0 && (
                                  <button
                                    type="button"
                                    className="cc-diff-cmt-btn"
                                    title="添加行内评论"
                                    aria-label={`在旧第 ${line.oldLine} 行添加评论`}
                                    onClick={() =>
                                      setDraftLine({ filePath: activeFile.path, lineNumber: line.oldLine, side: 'old' })
                                    }
                                  >
                                    +
                                  </button>
                                )}
                              </div>
                              {isDraftHere && renderInlineDraftCard()}
                            </div>
                          );
                        })}
                    </div>
                    <div>
                      {activeFile.lines
                        .filter((l) => l.kind !== 'del')
                        .map((line, i) => {
                          const isDraftHere =
                            draftLine &&
                            draftLine.filePath === activeFile.path &&
                            draftLine.side === 'new' &&
                            draftLine.lineNumber === line.newLine;
                          return (
                            <div key={`r-${i}`}>
                              <div
                                className={`cc-diff-row ${line.kind}`}
                                onTouchStart={(e) =>
                                  line.newLine > 0 && startLongPress(e, activeFile.path, line.newLine, 'new')
                                }
                                onTouchMove={handleLongPressMove}
                                onTouchEnd={cancelLongPress}
                                onTouchCancel={cancelLongPress}
                                onContextMenu={(e) => {
                                  if (!isFinePointerDevice()) e.preventDefault();
                                }}
                              >
                                <span className="cc-diff-ln">{line.newLine || ''}</span>
                                <span className="cc-diff-sig">{line.kind === 'add' ? '+' : ' '}</span>
                                <span className="cc-diff-code">{line.text}</span>
                                {line.newLine > 0 && (
                                  <button
                                    type="button"
                                    className="cc-diff-cmt-btn"
                                    title="添加行内评论"
                                    aria-label={`在第 ${line.newLine} 行添加评论`}
                                    onClick={() =>
                                      setDraftLine({ filePath: activeFile.path, lineNumber: line.newLine, side: 'new' })
                                    }
                                  >
                                    +
                                  </button>
                                )}
                              </div>
                              {isDraftHere && renderInlineDraftCard()}
                            </div>
                          );
                        })}
                    </div>
                  </>
                ) : (
                  activeFile.lines.map((line, i) => {
                    const lineNum = line.newLine || line.oldLine;
                    const side: 'old' | 'new' = line.newLine > 0 ? 'new' : 'old';
                    const lineComments = comments.filter(
                      (c) => c.filePath === activeFile.path && c.lineNumber === lineNum && lineNum > 0,
                    );
                    const isDraftHere =
                      draftLine &&
                      draftLine.filePath === activeFile.path &&
                      draftLine.side === side &&
                      draftLine.lineNumber === lineNum;
                    return (
                      <div key={i}>
                        <div
                          className={`cc-diff-row ${line.kind}`}
                          onTouchStart={(e) => lineNum > 0 && startLongPress(e, activeFile.path, lineNum, side)}
                          onTouchMove={handleLongPressMove}
                          onTouchEnd={cancelLongPress}
                          onTouchCancel={cancelLongPress}
                          onContextMenu={(e) => {
                            if (!isFinePointerDevice()) e.preventDefault();
                          }}
                        >
                          <span className="cc-diff-ln">{line.oldLine || ''}</span>
                          <span className="cc-diff-ln">{line.newLine || ''}</span>
                          <span className="cc-diff-sig">
                            {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                          </span>
                          <span className="cc-diff-code">{line.text}</span>
                          {lineNum > 0 && (
                            <button
                              type="button"
                              className="cc-diff-cmt-btn"
                              title="添加行内评论"
                              aria-label={`在第 ${lineNum} 行添加评论`}
                              onClick={() => setDraftLine({ filePath: activeFile.path, lineNumber: lineNum, side })}
                            >
                              +
                            </button>
                          )}
                        </div>
                        {isDraftHere && renderInlineDraftCard()}
                        {lineComments.map((cm) => (
                          <div key={cm.id} className="cc-comment-card">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                              <strong style={{ color: 'var(--ink)' }}>
                                你 · 行 {cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                              </strong>
                              <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                                {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                              </Badge>
                            </div>
                            <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                          </div>
                        ))}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {draftLine && (!activeFile || draftLine.filePath !== activeFile.path) && renderInlineDraftCard()}
          </Card>
        </div>
      )}

      <div
        className="cc-card"
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}
      >
        <span style={{ fontSize: 12, color: 'var(--dim)' }}>
          待发回行内评论：{unsentCount} 条
        </span>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <Button
            type="button"
            variant="danger"
            size="sm"
            disabled={busy}
            onClick={() => setDiscardModalOpen(true)}
          >
            丢弃并清理 worktree
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy || unsentCount === 0}
            onClick={handleSendComments}
          >
            打包评论发回 agent ({unsentCount})
          </Button>
          <Button
            type="button"
            variant={mergeConfirm.armed ? 'danger' : 'default'}
            size="sm"
            disabled={busy}
            onClick={() => mergeConfirm.trigger(() => handleFinish('merge'))}
          >
            {mergeConfirm.armed ? `确认合并到 ${task.baseBranch}？` : `合并到 ${task.baseBranch}`}
          </Button>
          {task.prUrl ? (
            <a
              href={task.prUrl}
              target="_blank"
              rel="noreferrer"
              className="cc-btn cc-btn-primary cc-btn-sm"
              style={{ textDecoration: 'none' }}
            >
              PR #{task.prNumber || ''} ↗
            </a>
          ) : (
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={() => void handleOpenPrDraft()}>
              推送并创建 PR
            </Button>
          )}
        </div>
      </div>

      <ConfirmModal
        open={discardModalOpen}
        title="确认丢弃并清理 worktree"
        description={`将彻底删除任务「${task.title}」的 worktree 及所有未合并的代码改动（分支 ${task.branchName || 'worktree'}）。`}
        warning="此操作不可撤销，所有未提交和未合并的改动将永久丢失。"
        confirmLabel="确认丢弃"
        danger
        busy={busy}
        onCancel={() => setDiscardModalOpen(false)}
        onConfirm={async () => {
          setDiscardModalOpen(false);
          await handleFinish('discard');
        }}
      />

      {prDraftOpen && (
        <div
          ref={prBackdropRef}
          role="dialog"
          aria-modal="true"
          aria-label="创建 GitHub Pull Request"
          className="v3-modal-backdrop"
          style={{ zIndex: 130 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !busy) setPrDraftOpen(false);
          }}
        >
          <div ref={prCardRef} className="v3-modal-card v3-pr-modal-card">
            <div className="v3-modal-head">
              <div style={{ minWidth: 0 }}>
                <h3 className="cc-card-title" style={{ margin: 0 }}>推送分支并创建 Pull Request</h3>
                <p className="cc-card-subtitle mono" style={{ margin: '2px 0 0' }}>
                  {task.branchName || 'HEAD'} → {task.baseBranch}
                </p>
              </div>
              <button
                type="button"
                className="v3-modal-close-btn"
                title="关闭 (Esc)"
                aria-label="关闭"
                onClick={() => setPrDraftOpen(false)}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            <div className="v3-pr-modal-body">
              <label className="cc-field">
                <span className="cc-label">PR 标题</span>
                <input className="cc-input" value={prTitle} onChange={(e) => setPrTitle(e.target.value)} />
              </label>
              <label className="cc-field">
                <span className="cc-label">PR 描述（已依据任务目标与实际 Diff 自动草拟，可编辑）</span>
                <textarea
                  className="cc-input mono"
                  style={{ minHeight: 160, padding: 10, resize: 'vertical' }}
                  value={prBody}
                  onChange={(e) => setPrBody(e.target.value)}
                />
              </label>
            </div>
            <div className="v3-pr-modal-foot">
              <Button type="button" size="sm" onClick={() => setPrDraftOpen(false)}>
                取消
              </Button>
              <Button type="button" variant="primary" size="sm" disabled={busy || !prTitle.trim()} onClick={() => void handleCreatePr()}>
                {busy ? '正在推送并创建…' : '确认创建 PR'}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
