import type { WorktreeMode } from '@cc-agent/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircleIcon,
  ArrowUpIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  GitForkIcon,
  MoreHorizontalIcon,
  ReplyIcon,
  RewindIcon,
} from '../../../components/ui/icons';
import type { ComposerChipItem, ThreadCheckpointItem } from '../../../lib/api';
import { hasActiveConfirmArm, useConfirmArm } from '../../../components/ui/ConfirmArm';
import {
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  VISUAL_VIEWPORT_EVENT,
} from '../../../lib/mobileTouch';
import { useCopyFeedback } from '../../../lib/shortcuts';
import { formatUiError } from '../../../lib/uiError';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../../lib/useModalFocus';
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
  const copyFeedback = useCopyFeedback(1600);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [disabledHint, setDisabledHint] = useState<string | null>(null);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [busyMode, setBusyMode] = useState<'chat' | 'files' | null>(null);
  const busy = busyMode !== null;
  const mountedRef = useRef(true);
  const rewindInFlightRef = useRef(false);
  const blockIdRef = useRef(blockId);
  blockIdRef.current = blockId;
  const disabledHintTimerRef = useRef<number | null>(null);
  const rewindWrapRef = useRef<HTMLDivElement | null>(null);
  const rewindTriggerRef = useRef<HTMLButtonElement | null>(null);
  const rewindPopRef = useRef<HTMLDivElement | null>(null);
  const [popPos, setPopPos] = useState<{
    left: number;
    top: number;
    openBelow: boolean;
    maxHeight: number;
  } | null>(null);

  useBackDismiss(
    confirmOpen,
    () => {
      if (busy || rewindInFlightRef.current) return false;
      setConfirmOpen(false);
      return true;
    },
    'message-rewind-confirm',
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (disabledHintTimerRef.current !== null) {
        window.clearTimeout(disabledHintTimerRef.current);
        disabledHintTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setConfirmOpen(false);
    setDisabledHint(null);
    setRewindError(null);
    if (disabledHintTimerRef.current !== null) {
      window.clearTimeout(disabledHintTimerRef.current);
      disabledHintTimerRef.current = null;
    }
  }, [blockId]);

  useLayoutEffect(() => {
    if ((!confirmOpen && !disabledHint) || !rewindWrapRef.current || typeof window === 'undefined') {
      setPopPos(null);
      return;
    }
    const update = () => {
      if (!rewindWrapRef.current) return;
      const rect = rewindWrapRef.current.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
      const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const margin = 10;
      const maxHeight = Math.max(120, vh - margin * 2);
      const popRect = rewindPopRef.current?.getBoundingClientRect();
      const popW = Math.min(286, vw - margin * 2);
      const popH = Math.min(maxHeight, popRect && popRect.height > 20 ? Math.ceil(popRect.height) : 160);
      const left = Math.max(margin, Math.min(vw - popW - margin, rect.right - popW));
      const spaceAbove = rect.top - (offsetTop + margin) - 6;
      const spaceBelow = offsetTop + vh - margin - rect.bottom - 6;
      const openBelow = spaceAbove < popH && spaceBelow > spaceAbove;
      const top = openBelow
        ? Math.max(offsetTop + margin, Math.min(offsetTop + vh - margin - popH, rect.bottom + 6))
        : Math.min(offsetTop + vh - margin, Math.max(offsetTop + margin + popH, rect.top - 6));
      setPopPos({ left, top, openBelow, maxHeight });
    };
    update();
    const raf = window.requestAnimationFrame(update);
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [confirmOpen, disabledHint, rewindError]);

  useEffect(() => {
    if (!confirmOpen && !disabledHint) return;
    const focusRaf =
      confirmOpen && isFinePointerDevice()
        ? window.requestAnimationFrame(() => {
            const firstBtn = rewindPopRef.current?.querySelector<HTMLButtonElement>('button:not([disabled])');
            if (firstBtn) firstBtn.focus();
            else rewindPopRef.current?.focus();
          })
        : null;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleChildPopover({ exclude: rewindPopRef.current })) return;
      if (!isTopmostModalContainer(rewindPopRef.current ?? rewindWrapRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (confirmOpen && !busy && !rewindInFlightRef.current) {
        setConfirmOpen(false);
        window.requestAnimationFrame(() => rewindTriggerRef.current?.focus());
      }
      if (disabledHint) setDisabledHint(null);
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (
        rewindWrapRef.current &&
        !rewindWrapRef.current.contains(target) &&
        (!rewindPopRef.current || !rewindPopRef.current.contains(target))
      ) {
        if (confirmOpen && !busy && !rewindInFlightRef.current) setConfirmOpen(false);
        if (disabledHint) setDisabledHint(null);
      }
    };
    const detachTouch = rewindPopRef.current
      ? attachTouchScrollGuard(rewindPopRef.current, { allowSelfVerticalScroll: true })
      : undefined;
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      if (focusRaf !== null) window.cancelAnimationFrame(focusRaf);
      detachTouch?.();
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [confirmOpen, disabledHint, busy]);

  const targetCp = isTaskMode ? findPrecedingCheckpoint(checkpoints, timestamp) : null;
  const rewindDisabled = isRunning || !targetCp || busy;
  const rewindTitle = busy
    ? '正在回退检查点…'
    : isRunning
      ? '任务运行中，请先中断后再回退'
      : !targetCp
        ? '首条消息或旧版 host 无前置检查点，可改用 Fork'
        : `回退至检查点 #${targetCp.turnSeq}（${targetCp.label || '快照'}）并填回输入框重编`;

  async function runRewind(restoreFiles: boolean) {
    if (!targetCp || !onRewindAndEdit || busy || rewindInFlightRef.current) return;
    rewindInFlightRef.current = true;
    const capturedBlockId = blockId;
    setBusyMode(restoreFiles ? 'files' : 'chat');
    setRewindError(null);
    try {
      await onRewindAndEdit(targetCp.turnSeq, restoreFiles, { text, chips });
      if (!mountedRef.current || blockIdRef.current !== capturedBlockId) return;
      setConfirmOpen(false);
    } catch (err) {
      if (!mountedRef.current || blockIdRef.current !== capturedBlockId) return;
      setRewindError(formatUiError(err, '回退检查点失败，请稍后重试'));
    } finally {
      rewindInFlightRef.current = false;
      if (mountedRef.current) {
        setBusyMode(null);
      }
    }
  }

  return (
    <div className={`v3-msg-actions user v5-icon-actions ${confirmOpen ? 'open' : ''} ${isRevealed ? 'is-revealed' : ''}`}>
      {text && (
        <button
          type="button"
          className={`v3-msg-act-btn v5-icon-act ${copyFeedback.state === 'ok' ? 'is-ok' : copyFeedback.state === 'fail' ? 'is-fail has-arm-label' : ''}`}
          data-tip={
            copyFeedback.state === 'ok'
              ? '已复制'
              : copyFeedback.state === 'fail'
                ? '复制失败'
                : '复制'
          }
          aria-label={
            copyFeedback.state === 'ok'
              ? '已复制用户消息'
              : copyFeedback.state === 'fail'
                ? '复制用户消息失败'
                : '复制用户消息'
          }
          onClick={(e) => {
            e.stopPropagation();
            void copyFeedback.copy(text);
          }}
        >
          {copyFeedback.state === 'ok' ? (
            <CheckIcon size={13} />
          ) : copyFeedback.state === 'fail' ? (
            <>
              <AlertCircleIcon size={13} />
              <span className="v5-arm-micro">失败</span>
            </>
          ) : (
            <CopyIcon size={13} />
          )}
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
            ref={rewindTriggerRef}
            type="button"
            className={`v3-msg-act-btn v5-icon-act ${rewindDisabled ? 'is-disabled' : ''}`}
            aria-disabled={rewindDisabled}
            aria-expanded={confirmOpen}
            aria-haspopup="dialog"
            data-tip={rewindTitle}
            aria-label="回退重编"
            onClick={(e) => {
              e.stopPropagation();
              if (busy || rewindInFlightRef.current) return;
              if (rewindDisabled) {
                setConfirmOpen(false);
                setDisabledHint(rewindTitle);
                if (disabledHintTimerRef.current !== null) {
                  window.clearTimeout(disabledHintTimerRef.current);
                }
                disabledHintTimerRef.current = window.setTimeout(() => {
                  disabledHintTimerRef.current = null;
                  if (mountedRef.current) setDisabledHint(null);
                }, 2800);
                return;
              }
              setDisabledHint(null);
              setRewindError(null);
              setConfirmOpen((v) => !v);
            }}
          >
            <RewindIcon size={13} />
          </button>
          {!confirmOpen &&
            disabledHint &&
            typeof document !== 'undefined' &&
            createPortal(
              <div
                ref={rewindPopRef}
                className="v3-rewind-confirm-pop v3-rewind-disabled-tip is-fixed-portal"
                role="status"
                aria-live="polite"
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
                tabIndex={-1}
                className="v3-rewind-confirm-pop is-fixed-portal"
                role="dialog"
                aria-label="确认从此消息回退重编"
                style={
                  popPos
                    ? {
                        left: popPos.left,
                        top: popPos.top,
                        maxHeight: popPos.maxHeight,
                        transform: popPos.openBelow ? undefined : 'translateY(-100%)',
                      }
                    : { visibility: 'hidden' }
                }
              >
                <div className="v3-rewind-confirm-title">
                  回退至 #{targetCp.turnSeq}（{targetCp.label || '前置快照'}）并回填草稿？
                </div>
                {taskMode !== 'worktree' ? (
                  <div className="v3-rewind-confirm-note">主目录直写模式仅支持回退对话，禁止回滚文件</div>
                ) : (
                  <div className="v3-rewind-confirm-note">「对话 + 文件」会覆盖该检查点之后工作区中未提交的文件改动</div>
                )}
                {rewindError && (
                  <div className="v3-tool-err-inline v3-rewind-error" role="alert">
                    {rewindError}
                  </div>
                )}
                <div className="v3-rewind-confirm-btns">
                  <button
                    type="button"
                    className="cc-mini-btn"
                    disabled={busy}
                    onClick={() => void runRewind(false)}
                  >
                    {busyMode === 'chat' ? '回退中…' : '仅回退对话'}
                  </button>
                  <button
                    type="button"
                    className="cc-mini-btn v3-danger-mini"
                    disabled={busy || taskMode !== 'worktree'}
                    title={taskMode !== 'worktree' ? '主目录直写模式禁止回滚文件' : '同时恢复工作区文件至该检查点'}
                    onClick={() => void runRewind(true)}
                  >
                    {busyMode === 'files' ? '回滚中…' : '对话 + 文件'}
                  </button>
                  <button
                    type="button"
                    className="cc-mini-btn"
                    disabled={busy}
                    onClick={() => {
                      setConfirmOpen(false);
                      window.requestAnimationFrame(() => rewindTriggerRef.current?.focus());
                    }}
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
  turnTps,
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
  turnTps?: string | null;
  onReply?: (blockId: string, text: string) => void;
  onScrollToTop: () => void;
  onForkFromEvent?: (eventId: string) => Promise<void>;
}) {
  const copyFeedback = useCopyFeedback(1600);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const forkConfirm = useConfirmArm(3500);
  const mountedRef = useRef(true);
  const forkInFlightRef = useRef(false);
  const blockIdRef = useRef(blockId);
  blockIdRef.current = blockId;
  const actionsRootRef = useRef<HTMLDivElement | null>(null);
  const mobileMoreTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const disarmFork = forkConfirm.disarm;
  useEffect(() => {
    setMobileMoreOpen(false);
    setForkError(null);
    disarmFork();
  }, [blockId, disarmFork]);

  useEffect(() => {
    if (!isMobileTouch) {
      setMobileMoreOpen(false);
      disarmFork();
    }
  }, [isMobileTouch, disarmFork]);

  useEffect(() => {
    if (!mobileMoreOpen && isMobileTouch) {
      disarmFork();
    }
  }, [mobileMoreOpen, isMobileTouch, disarmFork]);

  useEffect(() => {
    if (!mobileMoreOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (
        hasVisibleChildPopover({
          exclude: actionsRootRef.current,
          extraSelector: '.v3-rewind-confirm-pop',
        })
      ) {
        return;
      }
      if (!isTopmostModalContainer(actionsRootRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      setMobileMoreOpen(false);
      window.requestAnimationFrame(() => mobileMoreTriggerRef.current?.focus());
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && actionsRootRef.current?.contains(target)) return;
      setMobileMoreOpen(false);
    };
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [mobileMoreOpen]);

  const showSecondaryInline = !isMobileTouch || mobileMoreOpen;
  const keepActionsOpen = Boolean(mobileMoreOpen || forking || forkConfirm.armed || forkError);

  return (
    <div
      ref={actionsRootRef}
      className={`v3-msg-actions assistant v5-icon-actions${isLatest ? ' always-visible' : ''}${isRevealed ? ' is-revealed' : ''}${keepActionsOpen ? ' open' : ''}${forkError ? ' has-fork-error' : ''}`}
    >
      <div className="v5-msg-act-group">
        {text && (
          <button
            type="button"
            className={`v3-msg-act-btn v5-icon-act ${copyFeedback.state === 'ok' ? 'is-ok' : copyFeedback.state === 'fail' ? 'is-fail has-arm-label' : ''}`}
            data-tip={
              copyFeedback.state === 'ok'
                ? '已复制'
                : copyFeedback.state === 'fail'
                  ? '复制失败'
                  : '复制回复'
            }
            aria-label={
              copyFeedback.state === 'ok'
                ? '已复制本条回复'
                : copyFeedback.state === 'fail'
                  ? '复制本条回复失败'
                  : '复制本条回复'
            }
            onClick={(e) => {
              e.stopPropagation();
              void copyFeedback.copy(text);
            }}
          >
            {copyFeedback.state === 'ok' ? (
              <CheckIcon size={13} />
            ) : copyFeedback.state === 'fail' ? (
              <>
                <AlertCircleIcon size={13} />
                <span className="v5-arm-micro">失败</span>
              </>
            ) : (
              <CopyIcon size={13} />
            )}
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
            className={`v3-msg-act-btn v5-icon-act ${forkConfirm.armed ? 'v3-inline-confirm-danger has-arm-label' : forking ? 'has-arm-label' : ''}`}
            disabled={forking}
            data-tip={forking ? '正在分叉新会话…' : '从此条回复分叉新会话'}
            aria-label="从此条回复分叉出独立 Worktree 新会话"
            onClick={(e) => {
              e.stopPropagation();
              if (forkInFlightRef.current) return;
              const runFork = async () => {
                if (forkInFlightRef.current) return;
                forkInFlightRef.current = true;
                const capturedBlockId = blockId;
                setForking(true);
                setForkError(null);
                try {
                  await onForkFromEvent(capturedBlockId);
                } catch (err) {
                  if (!mountedRef.current || blockIdRef.current !== capturedBlockId) return;
                  setForkError(formatUiError(err, '分叉会话失败，请重试'));
                } finally {
                  forkInFlightRef.current = false;
                  if (mountedRef.current) {
                    setForking(false);
                  }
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
            {forking ? (
              <span className="v5-arm-micro">分叉中…</span>
            ) : (
              forkConfirm.armed && <span className="v5-arm-micro">确认?</span>
            )}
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
            ref={mobileMoreTriggerRef}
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
      {forkError && (
        <span className="v3-tool-err-inline v3-msg-fork-error" role="alert">
          <span className="v3-msg-fork-error-text">{forkError}</span>
          <button
            type="button"
            className="v3-msg-fork-error-close"
            aria-label="关闭分叉错误提示"
            onClick={(e) => {
              e.stopPropagation();
              setForkError(null);
            }}
          >
            <CloseIcon size={11} />
          </button>
        </span>
      )}
      {(turnDuration || turnTps || dayTime) && (
        <span className="v3-msg-act-meta mono" data-tip={dayTime?.full}>
          {[turnDuration, turnTps ? `TPS ${turnTps}` : null, dayTime?.short]
            .filter(Boolean)
            .join(' · ')}
        </span>
      )}
    </div>
  );
}
