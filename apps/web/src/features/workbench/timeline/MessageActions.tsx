import type { WorktreeMode } from '@cc-agent/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  GitForkIcon,
  MoreHorizontalIcon,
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
  isRevealed = false,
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
  isRevealed?: boolean;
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
  const rewindPopRef = useRef<HTMLDivElement | null>(null);
  const [popPos, setPopPos] = useState<{ left: number; top: number; openBelow: boolean } | null>(null);

  useLayoutEffect(() => {
    if ((!confirmOpen && !disabledHint) || !rewindWrapRef.current || typeof window === 'undefined') {
      setPopPos(null);
      return;
    }
    const update = () => {
      if (!rewindWrapRef.current) return;
      const rect = rewindWrapRef.current.getBoundingClientRect();
      const popW = Math.min(280, window.innerWidth - 20);
      const left = Math.max(10, Math.min(window.innerWidth - popW - 10, rect.right - popW));
      const openBelow = rect.top < 200;
      const top = openBelow ? Math.min(window.innerHeight - 160, rect.bottom + 6) : Math.max(10, rect.top - 6);
      setPopPos({ left, top, openBelow });
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [confirmOpen, disabledHint]);

  useEffect(() => {
    if (!confirmOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setConfirmOpen(false);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        rewindWrapRef.current &&
        !rewindWrapRef.current.contains(target) &&
        (!rewindPopRef.current || !rewindPopRef.current.contains(target))
      ) {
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
    <div className={`v3-msg-actions user v5-icon-actions ${confirmOpen ? 'open' : ''} ${isRevealed ? 'is-revealed' : ''}`}>
      {text && (
        <button
          type="button"
          className={`v3-msg-act-btn v5-icon-act ${copyState === 'ok' ? 'is-ok' : copyState === 'fail' ? 'is-fail' : ''}`}
          data-tip={copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制'}
          aria-label="复制用户消息"
          onClick={async (e) => {
            e.stopPropagation();
            const ok = await copyTextToClipboard(text);
            setCopyState(ok ? 'ok' : 'fail');
            window.setTimeout(() => setCopyState('idle'), 1500);
          }}
        >
          {copyState === 'ok' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
        </button>
      )}
      {text && onReply && (
        <button
          type="button"
          className="v3-msg-act-btn v5-icon-act"
          data-tip="引用回复"
          aria-label="引用回复"
          onClick={(e) => {
            e.stopPropagation();
            onReply(blockId, text);
          }}
        >
          <ReplyIcon size={13} />
        </button>
      )}
      {isTaskMode && onRewindAndEdit && (
        <div ref={rewindWrapRef} className="v3-rewind-inline-wrap">
          <button
            type="button"
            className={`v3-msg-act-btn v5-icon-act ${rewindDisabled ? 'is-disabled' : ''}`}
            aria-disabled={rewindDisabled}
            data-tip={rewindTitle}
            aria-label="回退重编"
            onClick={(e) => {
              e.stopPropagation();
              if (rewindDisabled) {
                setDisabledHint(rewindTitle);
                window.setTimeout(() => setDisabledHint(null), 2800);
                return;
              }
              setDisabledHint(null);
              setConfirmOpen((v) => !v);
            }}
          >
            <RewindIcon size={13} />
          </button>
          {disabledHint &&
            typeof document !== 'undefined' &&
            createPortal(
              <div
                ref={rewindPopRef}
                className="v3-rewind-confirm-pop v3-rewind-disabled-tip is-fixed-portal"
                role="status"
                style={
                  popPos
                    ? {
                        left: popPos.left,
                        top: popPos.top,
                        transform: popPos.openBelow ? undefined : 'translateY(-100%)',
                      }
                    : { visibility: 'hidden' }
                }
              >
                {disabledHint}
              </div>,
              document.body,
            )}
          {confirmOpen &&
            targetCp &&
            typeof document !== 'undefined' &&
            createPortal(
              <div
                ref={rewindPopRef}
                className="v3-rewind-confirm-pop is-fixed-portal"
                role="dialog"
                aria-label="确认从此消息回退重编"
                style={
                  popPos
                    ? {
                        left: popPos.left,
                        top: popPos.top,
                        transform: popPos.openBelow ? undefined : 'translateY(-100%)',
                      }
                    : { visibility: 'hidden' }
                }
              >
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
              </div>,
              document.body,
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
  isRevealed = false,
  isMobileTouch = false,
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
  isRevealed?: boolean;
  isMobileTouch?: boolean;
  dayTime?: DayAwareTime | null;
  turnDuration?: string | null;
  onReply?: (blockId: string, text: string) => void;
  onScrollToTop: () => void;
  onForkFromEvent?: (eventId: string) => Promise<void>;
}) {
  const [copyState, setCopyState] = useState<'idle' | 'ok' | 'fail'>('idle');
  const [forking, setForking] = useState(false);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const forkConfirm = useConfirmArm(3500);

  const showSecondaryInline = !isMobileTouch || mobileMoreOpen;

  return (
    <div
      className={`v3-msg-actions assistant v5-icon-actions ${isLatest ? 'always-visible' : ''} ${isRevealed ? 'is-revealed' : ''}`}
    >
      <div className="v5-msg-act-group">
        {text && (
          <button
            type="button"
            className={`v3-msg-act-btn v5-icon-act ${copyState === 'ok' ? 'is-ok' : copyState === 'fail' ? 'is-fail' : ''}`}
            data-tip={copyState === 'ok' ? '已复制' : copyState === 'fail' ? '复制失败' : '复制回复'}
            aria-label="复制本条回复"
            onClick={async (e) => {
              e.stopPropagation();
              const ok = await copyTextToClipboard(text);
              setCopyState(ok ? 'ok' : 'fail');
              window.setTimeout(() => setCopyState('idle'), 1500);
            }}
          >
            {copyState === 'ok' ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
          </button>
        )}
        {text && onReply && (
          <button
            type="button"
            className="v3-msg-act-btn v5-icon-act"
            data-tip="引用回复"
            aria-label="引用回复此条内容"
            onClick={(e) => {
              e.stopPropagation();
              onReply(blockId, text);
            }}
          >
            <ReplyIcon size={13} />
          </button>
        )}
        {showSecondaryInline && isTaskMode && onForkFromEvent && (
          <button
            type="button"
            className={`v3-msg-act-btn v5-icon-act ${forkConfirm.armed ? 'v3-inline-confirm-danger has-arm-label' : ''}`}
            disabled={forking}
            data-tip="从此条回复分叉新会话"
            aria-label="从此条回复分叉出独立 Worktree 新会话"
            onClick={(e) => {
              e.stopPropagation();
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
            <GitForkIcon size={13} />
            {forkConfirm.armed && <span className="v5-arm-micro">确认?</span>}
          </button>
        )}
        {showSecondaryInline && (
          <button
            type="button"
            className="v3-msg-act-btn v5-icon-act"
            data-tip="滚动至本条顶部"
            aria-label="将本条回复滚动至视口顶部"
            onClick={(e) => {
              e.stopPropagation();
              onScrollToTop();
            }}
          >
            <ArrowUpIcon size={13} />
          </button>
        )}
        {isMobileTouch && (
          <button
            type="button"
            className={`v3-msg-act-btn v5-icon-act ${mobileMoreOpen ? 'active' : ''}`}
            aria-expanded={mobileMoreOpen}
            aria-label="更多回复操作"
            onClick={(e) => {
              e.stopPropagation();
              setMobileMoreOpen((v) => !v);
            }}
          >
            <MoreHorizontalIcon size={13} />
          </button>
        )}
      </div>
      {(turnDuration || dayTime) && (
        <span className="v3-msg-act-meta mono" data-tip={dayTime?.full}>
          {turnDuration ? `${turnDuration}` : null}
          {turnDuration && dayTime ? ' · ' : null}
          {dayTime?.short}
        </span>
      )}
    </div>
  );
}
