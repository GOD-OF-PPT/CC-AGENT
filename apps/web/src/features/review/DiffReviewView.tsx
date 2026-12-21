import type { GitDiffFile } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react';
import { tasksApi, type DiffCommentItem, type TaskItem } from '../../lib/api';
import { CheckIcon, CloseIcon, RefreshIcon, SearchIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, FieldHint } from '../../components/ui/primitives';
import { ConfirmModal, useConfirmArm } from '../../components/ui/ConfirmArm';
import { isNoiseDiffFile, normalizeLineRange } from '../workbench/RightInspectorDock';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { useModalFocus } from '../../lib/useModalFocus';

const MAX_DIFF_LINES_INITIAL = 1500;

type SplitDiffPair = {
  left: GitDiffFile['lines'][number] | null;
  right: GitDiffFile['lines'][number] | null;
};

function buildSplitDiffRows(lines: GitDiffFile['lines'] | undefined): SplitDiffPair[] {
  const safeLines = Array.isArray(lines) ? lines : [];
  const out: SplitDiffPair[] = [];
  let i = 0;
  while (i < safeLines.length) {
    const cur = safeLines[i]!;
    if (cur.kind === 'del') {
      const dels: GitDiffFile['lines'] = [];
      const adds: GitDiffFile['lines'] = [];
      while (i < safeLines.length && safeLines[i]!.kind === 'del') {
        dels.push(safeLines[i]!);
        i++;
      }
      while (i < safeLines.length && safeLines[i]!.kind === 'add') {
        adds.push(safeLines[i]!);
        i++;
      }
      const maxLen = Math.max(dels.length, adds.length);
      for (let k = 0; k < maxLen; k++) {
        out.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
      continue;
    }
    if (cur.kind === 'add') {
      out.push({ left: null, right: cur });
      i++;
      continue;
    }
    out.push({ left: cur, right: cur });
    i++;
  }
  return out;
}

interface DiffReviewViewProps {
  task: TaskItem;
  comments: DiffCommentItem[];
  onRefresh: () => Promise<void>;
  onBack?: () => void;
  onAttachToComposer?: () => void;
}

export function DiffReviewView({ task, comments, onRefresh, onBack, onAttachToComposer }: DiffReviewViewProps) {
  const isNarrowSplit = useIsMobileTouch(768);
  const isCompactTree = useIsMobileTouch(980);
  const [files, setFiles] = useState<GitDiffFile[]>([]);
  const [totals, setTotals] = useState({ add: 0, del: 0 });
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [mode, setMode] = useState<'unified' | 'split'>('unified');
  const effectiveMode = isNarrowSplit ? 'unified' : mode;
  const [fileQuery, setFileQuery] = useState('');
  const [hideNoise, setHideNoise] = useState(false);
  const [treeOpen, setTreeOpen] = useState(false);
  const [expandedLargeFiles, setExpandedLargeFiles] = useState<Record<string, boolean>>({});
  const [viewedFiles, setViewedFiles] = useState<Record<string, boolean>>({});
  const [draftLine, setDraftLine] = useState<{
    filePath: string;
    lineNumber: number;
    endLine?: number;
    side: 'old' | 'new';
  } | null>(null);
  const [draftText, setDraftText] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prDraftOpen, setPrDraftOpen] = useState(false);
  const [prTitle, setPrTitle] = useState('');
  const [prBody, setPrBody] = useState('');
  const [prInitialSnapshot, setPrInitialSnapshot] = useState('');
  const [prError, setPrError] = useState<string | null>(null);
  const [discardModalOpen, setDiscardModalOpen] = useState(false);
  const mergeConfirm = useConfirmArm(3500);
  const prCloseConfirm = useConfirmArm(3500);
  const draftCancelConfirm = useConfirmArm(3000);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const draftCardRef = useRef<HTMLDivElement | null>(null);
  const fileSearchRef = useRef<HTMLInputElement | null>(null);
  const bannerAnchorRef = useRef<HTMLDivElement | null>(null);
  const prBackdropRef = useRef<HTMLDivElement | null>(null);
  const prCardRef = useRef<HTMLDivElement | null>(null);

  const isPrDirty = prDraftOpen && `${prTitle}\n${prBody}` !== prInitialSnapshot;

  function requestClosePrModal() {
    if (busy) return;
    if (isPrDirty) {
      prCloseConfirm.trigger(() => {
        setPrDraftOpen(false);
        setPrError(null);
      });
      return;
    }
    setPrDraftOpen(false);
    setPrError(null);
  }

  useBackDismiss(prDraftOpen, requestClosePrModal, 'diff-pr-modal');
  useModalFocus({
    open: prDraftOpen,
    containerRef: prCardRef,
    canClose: !busy,
    onClose: requestClosePrModal,
  });

  useEffect(() => {
    if ((error || notice) && bannerAnchorRef.current) {
      bannerAnchorRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error, notice]);

  useEffect(() => {
    if (!prDraftOpen) return;
    const cleanups: Array<() => void> = [];
    if (prBackdropRef.current) cleanups.push(attachBackdropTouchLock(prBackdropRef.current));
    if (prCardRef.current) {
      cleanups.push(attachTouchScrollGuard(prCardRef.current, { allowSelfVerticalScroll: true }));
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [prDraftOpen]);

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
      setError(formatUiError(err, '无法加载 Diff'));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    setFileQuery('');
    setViewedFiles({});
    setExpandedLargeFiles({});
    setSelectedIdx(0);
    setDraftLine(null);
    setDraftText('');
    setTreeOpen(false);
    void loadDiff();
  }, [task.id]);

  const noiseCount = useMemo(() => files.filter((f) => isNoiseDiffFile(f.path)).length, [files]);
  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    return files.filter((f) => {
      if (hideNoise && isNoiseDiffFile(f.path)) return false;
      if (q && !f.path.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [files, hideNoise, fileQuery]);

  useEffect(() => {
    if (selectedIdx >= filteredFiles.length && filteredFiles.length > 0) {
      setSelectedIdx(0);
    }
  }, [filteredFiles.length, selectedIdx]);

  // T3 Code Diff shortcuts: ⌘F focuses file filter; Alt+ArrowUp/Down steps files
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (prDraftOpen || discardModalOpen) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (isCompactTree) setTreeOpen(true);
        window.requestAnimationFrame(() => {
          fileSearchRef.current?.focus();
          fileSearchRef.current?.select();
        });
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        const tag = document.activeElement?.tagName;
        if (tag === 'TEXTAREA' || tag === 'INPUT') return;
        if (filteredFiles.length <= 1) return;
        e.preventDefault();
        setSelectedIdx((i) =>
          e.key === 'ArrowDown'
            ? (i + 1) % filteredFiles.length
            : (i - 1 + filteredFiles.length) % filteredFiles.length,
        );
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [filteredFiles.length, prDraftOpen, discardModalOpen, isCompactTree]);

  const activeFile = filteredFiles[selectedIdx] ?? null;
  const viewedCount = useMemo(
    () => files.filter((f) => Boolean(viewedFiles[f.path])).length,
    [files, viewedFiles],
  );
  const unsentCount = comments.filter((c) => !c.sentToAgent).length;

  const commentsByAnchorKey = useMemo(() => {
    const map = new Map<string, DiffCommentItem[]>();
    for (const c of comments) {
      const side = c.side === 'old' ? 'old' : 'new';
      const anchorLine = c.endLine ?? c.lineNumber;
      const key = `${c.filePath}::${side}::${anchorLine}`;
      const list = map.get(key);
      if (list) list.push(c);
      else map.set(key, [c]);
    }
    return map;
  }, [comments]);

  const activeFileOrphanedComments = useMemo(() => {
    if (!activeFile) return [];
    const safeLines = Array.isArray(activeFile.lines) ? activeFile.lines : [];
    const validOld = new Set<number>();
    const validNew = new Set<number>();
    for (const line of safeLines) {
      if (line.oldLine > 0) validOld.add(line.oldLine);
      if (line.newLine > 0) validNew.add(line.newLine);
    }
    return comments.filter((c) => {
      if (c.filePath !== activeFile.path) return false;
      const anchorLine = c.endLine ?? c.lineNumber;
      return c.side === 'old' ? !validOld.has(anchorLine) : !validNew.has(anchorLine);
    });
  }, [activeFile, comments]);

  const otherFilesOrphanedComments = useMemo(() => {
    const fileSet = new Set(files.map((f) => f.path));
    return comments.filter((c) => !fileSet.has(c.filePath));
  }, [files, comments]);

  async function handleSaveComment() {
    if (!draftLine || !draftText.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await tasksApi.addComment(task.id, {
        filePath: draftLine.filePath,
        lineNumber: draftLine.lineNumber,
        ...(draftLine.endLine && draftLine.endLine > draftLine.lineNumber
          ? { endLine: draftLine.endLine }
          : {}),
        side: draftLine.side,
        body: draftText.trim(),
      });
      setDraftLine(null);
      setDraftText('');
      setNotice('已保存行内批注，可继续添加或点击底部「发回批注」打包提交');
      await onRefresh();
    } catch (err) {
      setError(formatUiError(err, '添加批注失败'));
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
      setError(formatUiError(err, '发送批注失败'));
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenPrDraft() {
    setBusy(true);
    setError(null);
    setPrError(null);
    try {
      const draft = await tasksApi.draftPr(task.id);
      setPrTitle(draft.title);
      setPrBody(draft.body);
      setPrInitialSnapshot(`${draft.title}\n${draft.body}`);
      prCloseConfirm.disarm();
      setPrDraftOpen(true);
    } catch (err) {
      setError(formatUiError(err, '生成 PR 草稿失败'));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreatePr() {
    if (!prTitle.trim()) return;
    setBusy(true);
    setPrError(null);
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
      setPrError(formatUiError(err, '推送并创建 PR 失败'));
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
      if (action === 'discard') {
        setFiles([]);
        setTotals({ add: 0, del: 0 });
        await onRefresh();
      } else {
        await onRefresh();
        await loadDiff();
      }
    } catch (err) {
      setError(formatUiError(err, '收尾操作失败'));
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

  function selectCommentLine(
    filePath: string,
    lineNumber: number,
    side: 'old' | 'new',
    shiftKey: boolean,
  ) {
    if (lineNumber <= 0) return;
    if (shiftKey && draftLine && draftLine.filePath === filePath && draftLine.side === side) {
      if (typeof window !== 'undefined') {
        window.getSelection()?.removeAllRanges();
      }
      const range = normalizeLineRange(draftLine.lineNumber, lineNumber);
      setDraftLine({
        filePath,
        lineNumber: range.startLine,
        endLine: range.endLine,
        side,
      });
      return;
    }
    setDraftLine({ filePath, lineNumber, side });
  }

  function handleRowClickComment(
    e: React.MouseEvent,
    filePath: string,
    lineNumber: number,
    side: 'old' | 'new',
  ) {
    if (!isFinePointerDevice()) return;
    if (lineNumber <= 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, textarea, input, a')) return;
    if (!e.shiftKey) {
      const sel = typeof window !== 'undefined' ? window.getSelection()?.toString().trim() : '';
      if (sel) return;
    }
    selectCommentLine(filePath, lineNumber, side, e.shiftKey);
  }

  function cancelDraftComment() {
    if (draftText.trim()) {
      draftCancelConfirm.trigger(() => {
        setDraftLine(null);
        setDraftText('');
      });
      return;
    }
    setDraftLine(null);
    setDraftText('');
  }

  function renderInlineDraftCard() {
    if (!draftLine) return null;
    const fine = isFinePointerDevice();
    const rangeStr =
      draftLine.endLine && draftLine.endLine > draftLine.lineNumber
        ? `L${draftLine.lineNumber}–L${draftLine.endLine}`
        : `L${draftLine.lineNumber}`;
    return (
      <div ref={draftCardRef} className="cc-comment-card v3-inline-draft-card" style={{ margin: '6px 8px' }}>
        <div style={{ fontSize: 12, color: 'var(--blue)', marginBottom: 6 }} className="mono">
          添加行内批注：{draftLine.filePath}:{rangeStr} ({draftLine.side === 'old' ? '旧' : '新'}
          {fine ? ' · Shift+点击其他行可扩展多行范围' : ''})
        </div>
        <textarea
          autoFocus
          className="cc-input"
          style={{ height: 68, padding: 8, resize: 'vertical' }}
          value={draftText}
          onChange={(e) => {
            setDraftText(e.target.value);
            if (draftCancelConfirm.armed) draftCancelConfirm.disarm();
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !busy && draftText.trim()) {
              e.preventDefault();
              void handleSaveComment();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancelDraftComment();
            }
          }}
          placeholder={`输入审查批注（${formatShortcutForOs('⌘⏎')} 保存，Esc 取消）…`}
        />
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
          <Button
            type="button"
            size="sm"
            variant={draftCancelConfirm.armed ? 'danger' : 'ghost'}
            disabled={busy}
            onClick={cancelDraftComment}
          >
            {draftCancelConfirm.armed ? '确认丢弃草稿？' : '取消'}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            loading={busy}
            loadingLabel="保存中…"
            disabled={busy || !draftText.trim()}
            onClick={() => void handleSaveComment()}
          >
            保存批注
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="cc-diff-review-root" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0 }}>
      <div className="cc-diff-review-head">
        <div className="cc-diff-review-title-col">
          <div className="cc-diff-review-title-row">
            {onBack && (
              <Button type="button" size="sm" className="cc-diff-back-btn" onClick={onBack}>
                ← 返回工作台
              </Button>
            )}
            <strong className="cc-diff-review-title">{task.title}</strong>
          </div>
          <div className="cc-diff-review-meta mono">
            <span>{task.branchName || 'main'} → {task.baseBranch}</span>
            <span>· {files.length} 文件</span>
            <span style={{ color: 'var(--green)' }}>+{totals.add}</span>
            <span style={{ color: 'var(--red)' }}>-{totals.del}</span>
            {unsentCount > 0 && <span>· {unsentCount} 批注</span>}
          </div>
        </div>

        <div className="cc-diff-review-controls">
          {noiseCount > 0 && isCompactTree && (
            <button
              type="button"
              className={`cc-mini-btn ${hideNoise ? 'active' : ''}`}
              aria-pressed={hideNoise}
              onClick={() => setHideNoise((v) => !v)}
            >
              {hideNoise ? `已滤噪 (${noiseCount})` : `滤噪 (${noiseCount})`}
            </button>
          )}
          {!isNarrowSplit && (
            <div className="cc-segment cc-diff-mode-seg">
              <button
                type="button"
                className={effectiveMode === 'unified' ? 'active' : ''}
                onClick={() => setMode('unified')}
              >
                统一
              </button>
              <button
                type="button"
                className={effectiveMode === 'split' ? 'active' : ''}
                onClick={() => setMode('split')}
              >
                分栏
              </button>
            </div>
          )}
          <Button type="button" size="sm" aria-label="刷新 Diff" title="刷新 Diff" disabled={loading} onClick={() => void loadDiff()}>
            <RefreshIcon size={13} className={loading ? 'v3-spin-icon' : ''} />
            <span className="cc-diff-btn-label">{loading ? '刷新中…' : '刷新'}</span>
          </Button>
        </div>
      </div>

      <div ref={bannerAnchorRef}>
        {error && (
          <Banner tone="error" onDismiss={() => setError(null)}>
            {error}
          </Banner>
        )}
        {notice && (
          <Banner tone="green" onDismiss={() => setNotice(null)}>
            {notice}
          </Banner>
        )}
      </div>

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
          {isCompactTree ? (
            <details
              className="cc-card cc-review-tree cc-review-tree-disclosure"
              open={treeOpen}
              onToggle={(e) => setTreeOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="cc-review-tree-summary">
                <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 }}>
                  {activeFile ? activeFile.path.split('/').pop() || activeFile.path : `变更文件 (${filteredFiles.length})`}
                </span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}>
                  {filteredFiles.length > 0 ? `${selectedIdx + 1}/${filteredFiles.length}` : '0'} · {treeOpen ? '收起' : '切换文件'}
                </span>
              </summary>
              <div style={{ display: 'grid', gap: 8, marginTop: 10 }}>
                <div className="v3-diff-filter-input-wrap">
                  <SearchIcon size={12} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
                  <input
                    ref={fileSearchRef}
                    value={fileQuery}
                    onChange={(e) => setFileQuery(e.target.value)}
                    placeholder="筛选变更文件…"
                    aria-label="筛选变更文件"
                  />
                  {fileQuery && (
                    <button
                      type="button"
                      className="v4-search-clear-btn"
                      aria-label="清空文件筛选"
                      onClick={() => setFileQuery('')}
                    >
                      <CloseIcon size={10} />
                    </button>
                  )}
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, maxHeight: 220, overflowY: 'auto' }}>
                  {filteredFiles.length === 0 ? (
                    <div style={{ padding: '8px 6px', fontSize: 12, color: 'var(--quiet)' }}>
                      无匹配变更文件
                    </div>
                  ) : (
                    filteredFiles.map((f, idx) => {
                      const isViewed = Boolean(viewedFiles[f.path]);
                      return (
                        <button
                          key={f.path}
                          type="button"
                          className={`cc-nav-item ${idx === selectedIdx ? 'active' : ''} ${isViewed ? 'is-viewed-file' : ''}`}
                          onClick={() => {
                            setSelectedIdx(idx);
                            setTreeOpen(false);
                          }}
                          style={{ justifyContent: 'space-between', minWidth: 0 }}
                        >
                          <span className="mono" style={{ minWidth: 0, flex: 1, display: 'inline-flex', alignItems: 'center', gap: 5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12 }}>
                            {isViewed && <CheckIcon size={11} style={{ color: 'var(--green)', flexShrink: 0 }} />}
                            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.path}</span>
                          </span>
                          <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                            <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                            <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            </details>
          ) : (
          <Card
            title={`变更文件 (${filteredFiles.length}/${files.length})`}
            action={<span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>已阅 {viewedCount}/{files.length}</span>}
            className="cc-review-tree"
          >
            <div style={{ display: 'grid', gap: 8, marginBottom: 8 }}>
              <div className="v3-diff-filter-input-wrap">
                <SearchIcon size={12} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
                <input
                  ref={fileSearchRef}
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                  placeholder={`筛选变更文件 (${formatShortcutForOs('⌘F')})…`}
                  aria-label="筛选变更文件"
                />
                {fileQuery && (
                  <button
                    type="button"
                    className="v4-search-clear-btn"
                    aria-label="清空文件筛选"
                    onClick={() => setFileQuery('')}
                  >
                    <CloseIcon size={10} />
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                {noiseCount > 0 ? (
                  <button
                    type="button"
                    className={`cc-mini-btn ${hideNoise ? 'active' : ''}`}
                    onClick={() => setHideNoise((v) => !v)}
                  >
                    {hideNoise ? `已隐藏测试/锁 (${noiseCount})` : `隐藏测试/锁 (${noiseCount})`}
                  </button>
                ) : (
                  <span />
                )}
                {filteredFiles.length > 1 && (
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      title="上一文件 (⌥↑)"
                      onClick={() =>
                        setSelectedIdx((i) => (i - 1 + filteredFiles.length) % filteredFiles.length)
                      }
                    >
                      ↑ 上一
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      title="下一文件 (⌥↓)"
                      onClick={() => setSelectedIdx((i) => (i + 1) % filteredFiles.length)}
                    >
                      ↓ 下一
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 4, minWidth: 0 }}>
              {filteredFiles.length === 0 ? (
                <div style={{ padding: '10px 6px', fontSize: 12, color: 'var(--quiet)' }}>
                  无匹配变更文件
                </div>
              ) : (
                filteredFiles.map((f, idx) => {
                  const isViewed = Boolean(viewedFiles[f.path]);
                  const baseName = f.path.split('/').pop() || f.path;
                  const dirPrefix = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
                  return (
                    <button
                      key={f.path}
                      type="button"
                      title={f.path}
                      className={`cc-nav-item ${idx === selectedIdx ? 'active' : ''} ${isViewed ? 'is-viewed-file' : ''}`}
                      onClick={() => setSelectedIdx(idx)}
                      style={{ justifyContent: 'space-between', alignItems: 'flex-start', minWidth: 0 }}
                    >
                      <span
                        className="mono"
                        style={{
                          minWidth: 0,
                          flex: 1,
                          display: 'grid',
                          gap: 1,
                          textAlign: 'left',
                        }}
                      >
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
                          {isViewed && <CheckIcon size={11} style={{ color: 'var(--green)', flexShrink: 0 }} />}
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, fontWeight: 550 }}>
                            {baseName}
                          </span>
                        </span>
                        {dirPrefix && (
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 10.5, color: 'var(--quiet)' }}>
                            {dirPrefix}
                          </span>
                        )}
                      </span>
                      <span className="mono" style={{ fontSize: 11, flexShrink: 0 }}>
                        <span style={{ color: 'var(--green)' }}>+{f.additions}</span>{' '}
                        <span style={{ color: 'var(--red)' }}>-{f.deletions}</span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </Card>
          )}

          <Card
            title={activeFile ? (isNarrowSplit ? activeFile.path.split('/').pop() || activeFile.path : activeFile.path) : ''}
            subtitle={isFinePointerDevice() ? '点击代码行或 + 添加批注（Shift+点击框选多行）' : '长按代码行 340ms 或点 + 添加批注'}
            action={
              activeFile ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className={`v3-diff-viewed-btn ${viewedFiles[activeFile.path] ? 'active' : ''}`}
                    onClick={() => {
                      const nextVal = !viewedFiles[activeFile.path];
                      setViewedFiles((prev) => ({ ...prev, [activeFile.path]: nextVal }));
                      if (nextVal && filteredFiles.length > 1) {
                        const nextUnviewed = filteredFiles.findIndex(
                          (f, i) => i !== selectedIdx && !viewedFiles[f.path],
                        );
                        if (nextUnviewed >= 0) setSelectedIdx(nextUnviewed);
                      }
                    }}
                  >
                    <CheckIcon size={11} />
                    <span>{viewedFiles[activeFile.path] ? '已阅' : '标为已阅'}</span>
                  </button>
                  <Badge>{activeFile.status}</Badge>
                </div>
              ) : null
            }
          >
            {activeFile && (() => {
              const rawLines = Array.isArray(activeFile.lines) ? activeFile.lines : [];
              const isLargeFile = rawLines.length > MAX_DIFF_LINES_INITIAL && !expandedLargeFiles[activeFile.path];
              const displayLines = isLargeFile ? rawLines.slice(0, MAX_DIFF_LINES_INITIAL) : rawLines;
              if (rawLines.length === 0) {
                return (
                  <div style={{ padding: '18px 12px', fontSize: 12.5, color: 'var(--dim)' }}>
                    该文件暂无逐行文本 Diff（可能为二进制文件、空文件、权限变更或纯重命名）。
                  </div>
                );
              }
              return (
              <div
                className={`cc-diff-table ${effectiveMode === 'split' ? 'is-split' : ''}`}
                style={
                  effectiveMode === 'split'
                    ? {
                        display: 'grid',
                        gridTemplateColumns: 'minmax(0, 1fr)',
                        background: 'var(--surface)',
                        overflowX: 'auto',
                      }
                    : undefined
                }
              >
                {effectiveMode === 'split' ? (
                  buildSplitDiffRows(displayLines).map((pair, i) => {
                    const leftLine = pair.left;
                    const rightLine = pair.right;
                    const anchorEnd = draftLine?.endLine ?? draftLine?.lineNumber;
                    const leftComments =
                      leftLine && leftLine.oldLine > 0
                        ? commentsByAnchorKey.get(`${activeFile.path}::old::${leftLine.oldLine}`) ?? []
                        : [];
                    const rightComments =
                      rightLine && rightLine.newLine > 0
                        ? commentsByAnchorKey.get(`${activeFile.path}::new::${rightLine.newLine}`) ?? []
                        : [];
                    const isLeftDraft = Boolean(
                      leftLine &&
                        draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === 'old' &&
                        anchorEnd === leftLine.oldLine,
                    );
                    const isRightDraft = Boolean(
                      rightLine &&
                        draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === 'new' &&
                        anchorEnd === rightLine.newLine,
                    );
                    return (
                      <div key={`sp-${i}`} className="cc-diff-split-pair">
                        <div className="cc-diff-split-cell">
                          {leftLine ? (
                            <div
                              className={`cc-diff-row ${leftLine.kind}`}
                              onClick={(e) => handleRowClickComment(e, activeFile.path, leftLine.oldLine, 'old')}
                            >
                              <span className="cc-diff-ln">{leftLine.oldLine || ''}</span>
                              <span className="cc-diff-sig">{leftLine.kind === 'del' ? '−' : ' '}</span>
                              <span className="cc-diff-code">{leftLine.text}</span>
                              {leftLine.oldLine > 0 && (
                                <button
                                  type="button"
                                  className="cc-diff-cmt-btn"
                                  title="添加行内评论"
                                  aria-label={`在旧第 ${leftLine.oldLine} 行添加评论`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    selectCommentLine(activeFile.path, leftLine.oldLine, 'old', e.shiftKey);
                                  }}
                                >
                                  +
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="cc-diff-row cc-diff-row-filler" />
                          )}
                          {isLeftDraft && renderInlineDraftCard()}
                          {leftComments.map((cm) => (
                            <div key={cm.id} className="cc-comment-card">
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <strong style={{ color: 'var(--ink)' }}>
                                  你 · 旧行 {cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                                </strong>
                                <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                                  {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                                </Badge>
                              </div>
                              <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                            </div>
                          ))}
                        </div>
                        <div className="cc-diff-split-cell">
                          {rightLine ? (
                            <div
                              className={`cc-diff-row ${rightLine.kind}`}
                              onClick={(e) => handleRowClickComment(e, activeFile.path, rightLine.newLine, 'new')}
                            >
                              <span className="cc-diff-ln">{rightLine.newLine || ''}</span>
                              <span className="cc-diff-sig">{rightLine.kind === 'add' ? '+' : ' '}</span>
                              <span className="cc-diff-code">{rightLine.text}</span>
                              {rightLine.newLine > 0 && (
                                <button
                                  type="button"
                                  className="cc-diff-cmt-btn"
                                  title="添加行内评论"
                                  aria-label={`在第 ${rightLine.newLine} 行添加评论`}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    selectCommentLine(activeFile.path, rightLine.newLine, 'new', e.shiftKey);
                                  }}
                                >
                                  +
                                </button>
                              )}
                            </div>
                          ) : (
                            <div className="cc-diff-row cc-diff-row-filler" />
                          )}
                          {isRightDraft && renderInlineDraftCard()}
                          {rightComments.map((cm) => (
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
                      </div>
                    );
                  })
                ) : (
                  displayLines.map((line, i) => {
                    const lineNum = line.newLine || line.oldLine;
                    const side: 'old' | 'new' = line.newLine > 0 ? 'new' : 'old';
                    const lineComments =
                      lineNum > 0
                        ? commentsByAnchorKey.get(`${activeFile.path}::${side}::${lineNum}`) ?? []
                        : [];
                    const anchorEnd = draftLine?.endLine ?? draftLine?.lineNumber;
                    const inSelectedRange = Boolean(
                      draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === side &&
                        lineNum >= draftLine.lineNumber &&
                        lineNum <= (anchorEnd ?? draftLine.lineNumber),
                    );
                    const isDraftHere = Boolean(
                      draftLine &&
                        draftLine.filePath === activeFile.path &&
                        draftLine.side === side &&
                        anchorEnd === lineNum,
                    );
                    return (
                      <div key={i}>
                        <div
                          className={`cc-diff-row ${line.kind} ${inSelectedRange ? 'v3-diff-row-selected' : ''}`}
                          onClick={(e) => handleRowClickComment(e, activeFile.path, lineNum, side)}
                          onTouchStart={(e) => lineNum > 0 && startLongPress(e, activeFile.path, lineNum, side)}
                          onTouchMove={handleLongPressMove}
                          onTouchEnd={cancelLongPress}
                          onTouchCancel={cancelLongPress}
                          onContextMenu={(e) => {
                            if (!isFinePointerDevice()) e.preventDefault();
                          }}
                        >
                          {isNarrowSplit ? (
                            <span className="cc-diff-ln">{line.newLine || line.oldLine || ''}</span>
                          ) : (
                            <>
                              <span className="cc-diff-ln">{line.oldLine || ''}</span>
                              <span className="cc-diff-ln">{line.newLine || ''}</span>
                            </>
                          )}
                          <span className="cc-diff-sig">
                            {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
                          </span>
                          <span className="cc-diff-code">{line.text}</span>
                          {lineNum > 0 && (
                            <button
                              type="button"
                              className="cc-diff-cmt-btn"
                              title="添加行内批注"
                              aria-label={`在第 ${lineNum} 行添加批注`}
                              onClick={(e) => {
                                e.stopPropagation();
                                selectCommentLine(activeFile.path, lineNum, side, e.shiftKey);
                              }}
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
                                你 · {cm.side === 'old' ? '旧行' : '行'}{' '}
                                {cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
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
                {isLargeFile && (
                  <div style={{ padding: '10px 12px', borderTop: '1px solid var(--hair)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 12, color: 'var(--dim)' }}>
                      文件较大（共 {rawLines.length} 行），当前仅渲染前 {MAX_DIFF_LINES_INITIAL} 行以保持流畅
                    </span>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() =>
                        setExpandedLargeFiles((prev) => ({ ...prev, [activeFile.path]: true }))
                      }
                    >
                      展开剩余 {rawLines.length - MAX_DIFF_LINES_INITIAL} 行
                    </button>
                  </div>
                )}
              </div>
              );
            })()}

            {(activeFileOrphanedComments.length > 0 || otherFilesOrphanedComments.length > 0) && (
              <details style={{ marginTop: 10 }}>
                <summary style={{ cursor: 'pointer', fontSize: 12, color: 'var(--amber)' }}>
                  查看已变动或未在当前 Diff 块中的历史批注 ({activeFileOrphanedComments.length + otherFilesOrphanedComments.length})
                </summary>
                <div style={{ display: 'grid', gap: 6, marginTop: 8 }}>
                  {[...activeFileOrphanedComments, ...otherFilesOrphanedComments].map((cm) => (
                    <div key={cm.id} className="cc-comment-card">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong className="mono" style={{ fontSize: 11.5, color: 'var(--ink)' }}>
                          {cm.filePath}:{cm.endLine && cm.endLine > cm.lineNumber ? `${cm.lineNumber}–${cm.endLine}` : cm.lineNumber}
                        </strong>
                        <Badge tone={cm.resolvedAt ? 'default' : cm.sentToAgent ? 'green' : 'blue'}>
                          {cm.resolvedAt ? '已解决' : cm.sentToAgent ? '已发回' : '待发回'}
                        </Badge>
                      </div>
                      <p style={{ margin: '4px 0 0', color: 'var(--text)' }}>{cm.body}</p>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {draftLine && (!activeFile || draftLine.filePath !== activeFile.path) && renderInlineDraftCard()}
          </Card>
        </div>
      )}

      <div className="cc-card cc-diff-footer-bar">
        <div className="cc-diff-footer-secondary">
          <Button
            type="button"
            variant="danger"
            size="sm"
            disabled={busy || loading}
            onClick={() => setDiscardModalOpen(true)}
          >
            丢弃 worktree
          </Button>
          <span className="cc-diff-footer-count">
            待发批注：{unsentCount} 条
          </span>
        </div>
        <div className="cc-diff-footer-primary">
          {unsentCount > 0 && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={handleSendComments}
            >
              发回批注 ({unsentCount})
            </Button>
          )}
          {onAttachToComposer && unsentCount > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              title="关闭全屏 Diff 并将待发批注作为 Chip 挂入底部输入框，方便补充指示后再发"
              onClick={onAttachToComposer}
            >
              挂入输入框 ({unsentCount})
            </Button>
          )}
          <Button
            type="button"
            variant={mergeConfirm.armed ? 'danger' : 'default'}
            size="sm"
            disabled={busy || loading || files.length === 0}
            title={files.length === 0 ? '当前没有未合并代码改动' : undefined}
            onClick={() => mergeConfirm.trigger(() => handleFinish('merge'))}
          >
            {mergeConfirm.armed ? `确认合并？` : `合并到 ${task.baseBranch}`}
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
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={busy || loading || files.length === 0}
              title={files.length === 0 ? '当前没有未合并代码改动' : undefined}
              onClick={() => void handleOpenPrDraft()}
            >
              推送并建 PR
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
            if (e.target === e.currentTarget && !busy) requestClosePrModal();
          }}
        >
          <div ref={prCardRef} className="v3-modal-card v3-pr-modal-card" tabIndex={-1}>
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
                disabled={busy}
                onClick={requestClosePrModal}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            <div className="v3-pr-modal-body">
              {prError && (
                <Banner tone="error" onDismiss={() => setPrError(null)}>
                  {prError}
                </Banner>
              )}
              <label className="cc-field">
                <span className="cc-label">PR 标题</span>
                <input
                  className="cc-input"
                  value={prTitle}
                  disabled={busy}
                  onChange={(e) => {
                    setPrTitle(e.target.value);
                    if (prCloseConfirm.armed) prCloseConfirm.disarm();
                  }}
                />
                {!prTitle.trim() && <FieldHint tone="error">请填写 PR 标题后再创建</FieldHint>}
              </label>
              <label className="cc-field">
                <span className="cc-label">PR 描述（已依据任务目标与实际 Diff 自动草拟，可编辑）</span>
                <textarea
                  className="cc-input mono"
                  disabled={busy}
                  style={{ minHeight: 160, padding: 10, resize: 'vertical' }}
                  value={prBody}
                  onChange={(e) => {
                    setPrBody(e.target.value);
                    if (prCloseConfirm.armed) prCloseConfirm.disarm();
                  }}
                />
              </label>
            </div>
            <div className="v3-pr-modal-foot">
              <Button
                type="button"
                size="sm"
                variant={prCloseConfirm.armed ? 'danger' : 'ghost'}
                disabled={busy}
                onClick={requestClosePrModal}
              >
                {prCloseConfirm.armed ? '确认放弃修改？' : '取消'}
              </Button>
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={busy}
                loadingLabel="正在推送并创建…"
                disabled={busy || !prTitle.trim()}
                onClick={() => void handleCreatePr()}
              >
                确认创建 PR
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
