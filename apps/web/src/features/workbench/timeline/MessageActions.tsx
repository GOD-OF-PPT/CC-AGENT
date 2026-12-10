import type { WorktreeMode } from '@cc-agent/protocol';
import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  GitForkIcon,
  ReplyIcon,
  RewindIcon,
} from '../../../components/ui/icons';
import type { ComposerChipItem, ThreadCheckpointItem } from '../../../lib/api';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import { copyTextToClipboard, isFinePointerDevice } from '../../../lib/mobileTouch';
import type { DayAwareTime } from './timelineFormat';

export function findPrecedingCheckpoint(
  checkpoints: ReadonlyArray<ThreadCheckpointItem>,
  messageTimestamp?: string,
): ThreadCheckpointItem | null {
  if (!messageTimestamp || checkpoints.length === 0) return null;
  const msgMs = Date.parse(messageTimestamp);
  if (!Number.isFinite(msgMs)) return null;

  let best: ThreadCheckpointItem | null = null;
  let bestMs = -Infinity;
  for (const cp of checkpoints) {
    const cpMs = Date.parse(cp.createdAt);
    if (!Number.isFinite(cpMs)) continue;
    if (cpMs < msgMs && (cpMs > bestMs || (cpMs === bestMs && (!best || cp.turnSeq > best.turnSeq)))) {
      best = cp;
      bestMs = cpMs;
    }
  }
  return best;
}

export function UserMessageActions({
  blockId,
  text,
  chips,
  timestamp,
  isTaskMode,
  taskMode,
  isRunning,
  checkpoints,
  onReply,
  onRewindAndEdit,
}: {
  blockId: string;
  text: string;
  chips?: ComposerChipItem[];
  timestamp?: string;
  isTaskMode: boolean;
  taskMode?: WorktreeMode;
  isRunning: boolean;
  checkpoints: ReadonlyArray<ThreadCheckpointItem>;
  onReply?: (blockId: string, text: string) => void;
  onRewindAndEdit?: (
    turnSeq: number,
    restoreFiles: boolean,
    restoreDraft: { text: string; chips?: ComposerChipItem[] },
  ) => Promise<void>;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [disabledHint, setDisabledHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rewindWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!confirmOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setConfirmOpen(false);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (rewindWrapRef.current && !rewindWrapRef.current.contains(e.target as Node)) {
        setConfirmOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [confirmOpen]);

  const targetCp = isTaskMode ? findPrecedingCheckpoint(checkpoints, timestamp) : null;
  const rewindDisabled = isRunning || !targetCp || busy;
  const rewindTitle = isRunning
    ? '任务运行中，请先中断后再回退'
    : !targetCp
      ? '首条消息或旧版 host 无前置检查点，可改用 Fork'
      : `回退至检查点 #${targetCp.turnSeq}（${targetCp.label || '快照'}）并填回输入框重编`;

  async function runRewind(restoreFiles: boolean) {
    if (!targetCp || !onRewindAndEdit) return;
    setBusy(true);
    try {
      await onRewindAndEdit(targetCp.turnSeq, restoreFiles, { text, chips });
      setConfirmOpen(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`v3-msg-actions user ${confirmOpen ? 'open' : ''}`}>
      {text && (
        <button
          type="button"
          className="v3-msg-act-btn"
          title="复制用户消息"
          onClick={async () => {
            const ok = await copyTextToClipboard(text);
            setCopyState(ok ? 'ok' : 'fail');
            window.setTimeout(() => setCopyState('idle'), 1500);
          }}
        >
          {copyState === 'ok' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}</span>
        </button>
      )}
      {text && onReply && (
        <button
          type="button"
          className="v3-msg-act-btn"
          title="引用此条消息并回复"
          onClick={() => onReply(blockId, text)}
        >
          <ReplyIcon size={12} />
          <span>回复</span>
        </button>
      )}
      {isTaskMode && onRewindAndEdit && (
        <div ref={rewindWrapRef} className="v3-rewind-inline-wrap">
          <button
            type="button"
            className={`v3-msg-act-btn ${rewindDisabled ? 'is-disabled' : ''}`}
            aria-disabled={rewindDisabled}
            title={rewindTitle}
            onClick={() => {
              if (rewindDisabled) {
                setDisabledHint(rewindTitle);
                window.setTimeout(() => setDisabledHint(null), 2800);
                return;
              }
              setDisabledHint(null);
              setConfirmOpen((v) => !v);
            }}
          >
            <RewindIcon size={12} />
            <span>回退重编</span>
          </button>
          {disabledHint && (
            <div className="v3-rewind-confirm-pop v3-rewind-disabled-tip" role="status">
              {disabledHint}
            </div>
          )}
          {confirmOpen && targetCp && (
            <div className="v3-rewind-confirm-pop" role="dialog" aria-label="确认从此消息回退重编">
              <div className="v3-rewind-confirm-title">
                回退至 #{targetCp.turnSeq}（{targetCp.label || '前置快照'}）并回填草稿？
              </div>
              {taskMode !== 'worktree' && (
                <div className="v3-rewind-confirm-note">主目录直写模式仅支持回退对话，禁止回滚文件</div>
              )}
              <div className="v3-rewind-confirm-btns">
                <button
                  type="button"
                  className="cc-mini-btn"
                  disabled={busy}
                  onClick={() => void runRewind(false)}
                >
                  仅回退对话
                </button>
                <button
                  type="button"
                  className="cc-mini-btn v3-danger-mini"
                  disabled={busy || taskMode !== 'worktree'}
                  title={taskMode !== 'worktree' ? '主目录直写模式禁止回滚文件' : '同时恢复工作区文件至该检查点'}
                  onClick={() => void runRewind(true)}
                >
                  对话 + 文件
                </button>
                <button
                  type="button"
                  className="cc-mini-btn"
                  disabled={busy}
                  onClick={() => setConfirmOpen(false)}
                >
                  取消
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function AssistantMessageActions({
  blockId,
  text,
  isLatest,
  isTaskMode,
  dayTime,
  turnDuration,
  onReply,
  onScrollToTop,
  onForkFromEvent,
}: {
  blockId: string;
  text: string;
  isLatest: boolean;
  isTaskMode: boolean;
  dayTime?: DayAwareTime | null;
  turnDuration?: string | null;
  onReply?: (blockId: string, text: string) => void;
  onScrollToTop: () => void;
  onForkFromEvent?: (eventId: string) => Promise<void>;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [forking, setForking] = useState(false);
  const forkConfirm = useConfirmArm(3500);

  return (
    <div className={`v3-msg-actions assistant ${isLatest ? 'always-visible' : ''}`}>
      {text && (
        <button
          type="button"
          className="v3-msg-act-btn"
          title="复制本条回复"
          onClick={async () => {
            const ok = await copyTextToClipboard(text);
            setCopyState(ok ? 'ok' : 'fail');
            window.setTimeout(() => setCopyState('idle'), 1500);
          }}
        >
          {copyState === 'ok' ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
          <span>{copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}</span>
        </button>
      )}
      {text && onReply && (
        <button
          type="button"
          className="v3-msg-act-btn"
          title="引用回复此条内容"
          onClick={() => onReply(blockId, text)}
        >
          <ReplyIcon size={12} />
          <span>回复</span>
        </button>
      )}
      <button
        type="button"
        className="v3-msg-act-btn"
        title="将本条回复滚动至视口顶部"
        onClick={onScrollToTop}
      >
        <ArrowUpIcon size={12} />
        <span>滚到顶部</span>
      </button>
      {isTaskMode && onForkFromEvent && (
        <button
          type="button"
          className={`v3-msg-act-btn ${forkConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
          disabled={forking}
          title="从此条回复分叉出独立 Worktree 新会话"
          onClick={() => {
            const runFork = async () => {
              setForking(true);
              try {
                await onForkFromEvent(blockId);
              } finally {
                setForking(false);
              }
            };
            if (!isFinePointerDevice()) {
              forkConfirm.trigger(runFork);
            } else {
              void runFork();
            }
          }}
        >
          <GitForkIcon size={12} />
          <span>{forking ? '分叉中…' : forkConfirm.armed ? '确认分叉？' : '从此分叉'}</span>
        </button>
      )}
      {(turnDuration || dayTime) && (
        <span className="v3-msg-act-meta mono" title={dayTime?.full}>
          {turnDuration ? `用时 ${turnDuration}` : null}
          {turnDuration && dayTime ? ' · ' : null}
          {dayTime?.short}
        </span>
      )}
    </div>
  );
}
