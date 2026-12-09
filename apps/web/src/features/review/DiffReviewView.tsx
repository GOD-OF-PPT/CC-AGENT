import type { GitDiffFile } from '@cc-agent/protocol';
import { useEffect, useRef, useState } from 'react';
import { tasksApi, type DiffCommentItem, type TaskItem } from '../../lib/api';
import { CloseIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card } from '../../components/ui/primitives';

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
  const longPressTimerRef = useRef<number | null>(null);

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

  function startLongPress(filePath: string, lineNumber: number, side: 'old' | 'new') {
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = window.setTimeout(() => {
      setDraftLine({ filePath, lineNumber, side });
    }, 340);
  }

  function cancelLongPress() {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }

  return (
    <div style={{ display: 'grid', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {onBack && (
              <Button type="button" size="sm" onClick={onBack}>
                ← 返回工作台
              </Button>
            )}
            <strong style={{ color: 'var(--ink)', fontSize: 16 }}>Diff 审查：{task.title}</strong>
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
            <div style={{ display: 'grid', gap: 4 }}>
              {files.map((f, idx) => (
                <button
                  key={f.path}
                  type="button"
                  className={`cc-nav-item ${idx === selectedIdx ? 'active' : ''}`}
                  onClick={() => setSelectedIdx(idx)}
                  style={{ justifyContent: 'space-between' }}
                >
                  <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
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
              <div className="cc-diff-table" style={mode === 'split' ? { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1, background: 'var(--hair)' } : undefined}>
                {mode === 'split' ? (
                  <>
                    <div>
                      {activeFile.lines
                        .filter((l) => l.kind !== 'add')
                        .map((line, i) => (
                          <div key={`l-${i}`} className={`cc-diff-row ${line.kind}`}>
                            <span className="cc-diff-ln">{line.oldLine || ''}</span>
                            <span className="cc-diff-sig">{line.kind === 'del' ? '−' : ' '}</span>
                            <span className="cc-diff-code">{line.text}</span>
                          </div>
                        ))}
                    </div>
                    <div>
                      {activeFile.lines
                        .filter((l) => l.kind !== 'del')
                        .map((line, i) => (
                          <div key={`r-${i}`} className={`cc-diff-row ${line.kind}`}>
                            <span className="cc-diff-ln">{line.newLine || ''}</span>
                            <span className="cc-diff-sig">{line.kind === 'add' ? '+' : ' '}</span>
                            <span className="cc-diff-code">{line.text}</span>
                            {line.newLine > 0 && (
                              <button
                                type="button"
                                className="cc-diff-cmt-btn"
                                title="添加行内评论"
                                onClick={() => setDraftLine({ filePath: activeFile.path, lineNumber: line.newLine, side: 'new' })}
                              >
                                +
                              </button>
                            )}
                          </div>
                        ))}
                    </div>
                  </>
                ) : (
                  activeFile.lines.map((line, i) => {
                    const lineNum = line.newLine || line.oldLine;
                    const side: 'old' | 'new' = line.newLine > 0 ? 'new' : 'old';
                    const lineComments = comments.filter(
                      (c) => c.filePath === activeFile.path && c.lineNumber === lineNum && lineNum > 0,
                    );
                    return (
                      <div key={i}>
                        <div
                          className={`cc-diff-row ${line.kind}`}
                          onTouchStart={() => lineNum > 0 && startLongPress(activeFile.path, lineNum, side)}
                          onTouchEnd={cancelLongPress}
                          onTouchMove={cancelLongPress}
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
                              onClick={() => setDraftLine({ filePath: activeFile.path, lineNumber: lineNum, side })}
                            >
                              +
                            </button>
                          )}
                        </div>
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

            {draftLine && (
              <div className="cc-comment-card" style={{ marginTop: 10 }}>
                <div style={{ fontSize: 12, color: 'var(--blue)', marginBottom: 6 }} className="mono">
                  添加行内评论：{draftLine.filePath}:{draftLine.lineNumber}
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
            )}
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
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button type="button" variant="danger" size="sm" disabled={busy} onClick={() => handleFinish('discard')}>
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
          <Button type="button" size="sm" disabled={busy} onClick={() => handleFinish('merge')}>
            合并到 {task.baseBranch}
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

      {prDraftOpen && (
        <div
          role="dialog"
          aria-label="创建 GitHub Pull Request"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 85,
            background: 'rgba(0,0,0,0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div className="cc-card" style={{ width: '100%', maxWidth: 560, display: 'grid', gap: 10 }}>
            <div className="cc-card-header" style={{ marginBottom: 0 }}>
              <div>
                <h3 className="cc-card-title">推送分支并创建 Pull Request</h3>
                <p className="cc-card-subtitle mono">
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
            <label className="cc-field">
              <span className="cc-label">PR 标题</span>
              <input className="cc-input" value={prTitle} onChange={(e) => setPrTitle(e.target.value)} />
            </label>
            <label className="cc-field">
              <span className="cc-label">PR 描述（已依据任务目标与实际 Diff 自动草拟，可编辑）</span>
              <textarea
                className="cc-input mono"
                style={{ height: 180, padding: 10, resize: 'vertical' }}
                value={prBody}
                onChange={(e) => setPrBody(e.target.value)}
              />
            </label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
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
