import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRightIcon,
  ClockIcon,
  CloseIcon,
  EditPenIcon,
  RefreshIcon,
  SearchIcon,
  ShieldIcon,
} from '../../../components/ui/icons';
import { Badge, Button, StatePanel } from '../../../components/ui/primitives';
import {
  tasksApi,
  type TaskSupervisorEntryItem,
  type TaskTurnIndexItem,
} from '../../../lib/api';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  useBackDismiss,
} from '../../../lib/mobileTouch';
import { formatUiError } from '../../../lib/uiError';
import { useModalFocus } from '../../../lib/useModalFocus';
import { formatDayAwareTime } from './timelineFormat';

export interface TurnDirectoryEntry {
  id: string;
  turnNumber: number;
  preview: string;
  text: string;
  timestamp?: string;
  source: 'live' | 'imported';
  isLoaded: boolean;
}

export function TurnDirectorySheet({
  open,
  onClose,
  items,
  loading,
  jumpingTurnId,
  isMobileTouch,
  onJumpToTurn,
  onReusePrompt,
}: {
  open: boolean;
  onClose: () => void;
  items: ReadonlyArray<TurnDirectoryEntry>;
  loading?: boolean;
  jumpingTurnId?: string | null;
  isMobileTouch?: boolean;
  onJumpToTurn: (turn: TurnDirectoryEntry) => void;
  onReusePrompt: (text: string) => void;
}) {
  const [filterQuery, setFilterQuery] = useState('');
  const [newestFirst, setNewestFirst] = useState(true);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useModalFocus({
    open,
    containerRef: cardRef,
    onClose,
    canClose: !jumpingTurnId,
  });
  useBackDismiss(open, () => {
    if (jumpingTurnId) return true;
    onClose();
  });

  useEffect(() => {
    if (!open) return;
    setFilterQuery('');
    const releaseBody = isMobileTouch ? acquireModelSheetBodyLock() : undefined;
    const releaseBackdrop =
      isMobileTouch && backdropRef.current ? attachBackdropTouchLock(backdropRef.current) : undefined;
    return () => {
      releaseBackdrop?.();
      releaseBody?.();
    };
  }, [open, isMobileTouch]);

  const orderedItems = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    const filtered = q
      ? items.filter(
          (it) =>
            it.text.toLowerCase().includes(q) ||
            it.preview.toLowerCase().includes(q) ||
            `#${it.turnNumber}`.includes(q) ||
            String(it.turnNumber) === q,
        )
      : [...items];
    return newestFirst ? [...filtered].reverse() : filtered;
  }, [items, filterQuery, newestFirst]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <>
      <div
        ref={backdropRef}
        className="v3-model-sheet-backdrop"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="提问历史目录"
        tabIndex={-1}
        className={`v3-turn-dir-sheet ${isMobileTouch ? 'is-mobile' : 'is-desktop'}`}
      >
        {isMobileTouch && <div className="v5-sheet-grabber" aria-hidden="true" />}
        <div className="v3-turn-dir-head">
          <div className="v3-turn-dir-title-wrap">
            <ClockIcon size={15} />
            <strong>提问历史目录</strong>
            <Badge tone="default">{items.length} 轮</Badge>
          </div>
          <div className="v3-turn-dir-head-actions">
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => setNewestFirst((v) => !v)}
              aria-label={newestFirst ? '切换为按时间正序' : '切换为最新提问优先'}
            >
              {newestFirst ? '最新优先 ↓' : '时间正序 ↑'}
            </button>
            <button
              type="button"
              className="v3-modal-close-btn"
              aria-label="关闭提问历史目录"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </div>

        <div
          className="v3-turn-dir-search-row"
          data-escape-trap={filterQuery ? 'true' : undefined}
        >
          <SearchIcon size={14} className="v3-turn-dir-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="v3-turn-dir-search-input"
            value={filterQuery}
            placeholder="搜索历史提问关键词或 #轮次…"
            aria-label="搜索历史提问"
            onChange={(e) => setFilterQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape' && filterQuery) {
                e.preventDefault();
                e.stopPropagation();
                setFilterQuery('');
              }
            }}
          />
          {filterQuery && (
            <button
              type="button"
              className="cc-mini-btn"
              onClick={() => {
                setFilterQuery('');
                inputRef.current?.focus();
              }}
            >
              清空
            </button>
          )}
        </div>

        <div className="v3-turn-dir-body">
          {loading && items.length === 0 ? (
            <StatePanel
              variant="loading"
              title="正在读取完整提问目录…"
              description="正在汇总本会话的所有真实用户提问记录。"
            />
          ) : items.length === 0 ? (
            <StatePanel
              variant="empty"
              title="当前会话暂无用户提问记录"
              description="发送首条指令后，这里会完整保留本会话每一轮提问并支持跨段跳转。"
            />
          ) : orderedItems.length === 0 ? (
            <StatePanel
              variant="empty"
              title={`未找到匹配「${filterQuery}」的提问`}
              description="请尝试缩短关键词或按 #轮次 检索。"
              actionLabel="清空筛选"
              onAction={() => setFilterQuery('')}
            />
          ) : (
            <ul className="v3-turn-dir-list">
              {orderedItems.map((it) => {
                const dayTime = formatDayAwareTime(it.timestamp);
                const isJumping = jumpingTurnId === it.id;
                return (
                  <li key={it.id} className="v3-turn-dir-item">
                    <button
                      type="button"
                      className={`v3-turn-dir-main-btn ${it.isLoaded ? 'is-loaded' : 'is-cloud'}`}
                      disabled={Boolean(jumpingTurnId)}
                      onClick={() => onJumpToTurn(it)}
                    >
                      <div className="v3-turn-dir-item-meta">
                        <span className="v3-turn-dir-num mono">#{it.turnNumber}</span>
                        {dayTime?.short && (
                          <span className="v3-turn-dir-time mono">{dayTime.short}</span>
                        )}
                        {it.source === 'imported' && (
                          <span className="v3-turn-dir-tag">接管前</span>
                        )}
                        <span className={`v3-turn-dir-status ${it.isLoaded ? 'loaded' : 'cloud'}`}>
                          {isJumping ? '加载定位中…' : it.isLoaded ? '已加载' : '云端按需跳转'}
                        </span>
                      </div>
                      <div className="v3-turn-dir-preview">
                        {it.text.trim() || it.preview}
                      </div>
                    </button>
                    {it.text.trim() && (
                      <div className="v3-turn-dir-item-foot">
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            onReusePrompt(it.text);
                            onClose();
                          }}
                        >
                          <EditPenIcon size={11} />
                          <span>填入输入框</span>
                        </button>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          disabled={Boolean(jumpingTurnId)}
                          onClick={() => onJumpToTurn(it)}
                        >
                          <span>{isJumping ? '定位中…' : '定位到此轮'}</span>
                          <ArrowRightIcon size={11} />
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}

const SUPERVISOR_REASON_LABEL: Record<string, string> = {
  periodic: '定时巡检',
  event: '子任务事件',
  stall: '防卡死唤醒',
  manual: '手动巡检',
};

export function SupervisorInspectionSheet({
  open,
  onClose,
  taskId,
  wakeCount,
  isMobileTouch,
}: {
  open: boolean;
  onClose: () => void;
  taskId: string | null;
  wakeCount: number;
  isMobileTouch?: boolean;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<TaskSupervisorEntryItem[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useModalFocus({
    open,
    containerRef: cardRef,
    onClose,
  });
  useBackDismiss(open, onClose);

  useEffect(() => {
    if (!open) return;
    const releaseBody = isMobileTouch ? acquireModelSheetBodyLock() : undefined;
    const releaseBackdrop =
      isMobileTouch && backdropRef.current ? attachBackdropTouchLock(backdropRef.current) : undefined;
    return () => {
      releaseBackdrop?.();
      releaseBody?.();
    };
  }, [open, isMobileTouch]);

  useEffect(() => {
    if (!open || !taskId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    tasksApi
      .supervisorEvents(taskId)
      .then((res) => {
        if (cancelled) return;
        setItems(res.items ?? []);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(formatUiError(err, '加载督导巡检记录失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, taskId, reloadTick]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <>
      <div
        ref={backdropRef}
        className="v3-model-sheet-backdrop"
        aria-hidden="true"
        onClick={onClose}
      />
      <div
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label="独立督导巡检记录"
        tabIndex={-1}
        className={`v3-turn-dir-sheet ${isMobileTouch ? 'is-mobile' : 'is-desktop'}`}
      >
        {isMobileTouch && <div className="v5-sheet-grabber" aria-hidden="true" />}
        <div className="v3-turn-dir-head">
          <div className="v3-turn-dir-title-wrap">
            <ShieldIcon size={15} />
            <strong>独立督导巡检记录</strong>
            <Badge tone="default">{items.length || wakeCount} 次</Badge>
          </div>
          <div className="v3-turn-dir-head-actions">
            <button
              type="button"
              className="cc-mini-btn"
              disabled={loading}
              onClick={() => setReloadTick((n) => n + 1)}
              aria-label="刷新督导记录"
            >
              <RefreshIcon size={12} className={loading ? 'v3-spin-icon' : ''} />
              <span>刷新</span>
            </button>
            <button
              type="button"
              className="v3-modal-close-btn"
              aria-label="关闭督导巡检面板"
              onClick={onClose}
            >
              <CloseIcon size={15} />
            </button>
          </div>
        </div>
        <div className="v3-turn-dir-subnote">
          只读监督者（Supervisor）后台巡检记录已从主对话流剥离，保持主线阅读连贯。
        </div>

        <div className="v3-turn-dir-body">
          {loading && items.length === 0 ? (
            <StatePanel
              variant="loading"
              title="正在加载督导巡检记录…"
              description="正在汇总后台监督者会话的巡检结论。"
            />
          ) : error ? (
            <StatePanel
              variant="error"
              title="加载督导记录失败"
              description={error}
              actionLabel="重试"
              onAction={() => setReloadTick((n) => n + 1)}
            />
          ) : items.length === 0 ? (
            <StatePanel
              variant="empty"
              title="暂无督导巡检记录"
              description="当多角色团队监督者触发定时或事件巡检时，评估结论将收纳于此。"
            />
          ) : (
            <ul className="v3-turn-dir-list">
              {items.map((entry) => {
                const dayTime = formatDayAwareTime(entry.wakeAt);
                return (
                  <li key={entry.id} className="v3-turn-dir-item is-static">
                    <div className="v3-turn-dir-item-meta">
                      <Badge tone={entry.errorMessage ? 'red' : 'default'}>
                        {SUPERVISOR_REASON_LABEL[entry.reason] ?? entry.reason}
                      </Badge>
                      {dayTime?.short && (
                        <span className="v3-turn-dir-time mono">{dayTime.short}</span>
                      )}
                      <span className="v3-turn-dir-time mono">
                        {entry.harness} · {entry.model}
                      </span>
                      {entry.toolCount > 0 && (
                        <span className="v3-turn-dir-tag mono">{entry.toolCount} 次只读调用</span>
                      )}
                    </div>
                    {entry.note && (
                      <div className="v3-turn-dir-note mono">{entry.note}</div>
                    )}
                    {entry.errorMessage ? (
                      <div className="v3-turn-dir-err">{entry.errorMessage}</div>
                    ) : (
                      <div className="v3-turn-dir-reply">
                        {entry.replyText || '（巡检已完成，无额外纠偏备注）'}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}

export function buildTurnDirectoryEntries(params: {
  turnIndex?: ReadonlyArray<TaskTurnIndexItem>;
  loadedUserBlockIds: ReadonlySet<string>;
  fallbackUserBlocks?: ReadonlyArray<{
    id: string;
    text: string;
    timestamp?: string;
  }>;
}): TurnDirectoryEntry[] {
  const { turnIndex, loadedUserBlockIds, fallbackUserBlocks } = params;
  if (turnIndex && turnIndex.length > 0) {
    return turnIndex.map((t) => {
      const importedDomId = t.id.startsWith('hist-m-') ? t.id : `hist-m-${t.id}`;
      const isLoaded =
        loadedUserBlockIds.has(t.id) ||
        (t.source === 'imported' && loadedUserBlockIds.has(importedDomId));
      return {
        id: t.source === 'imported' ? importedDomId : t.id,
        turnNumber: t.turnNumber,
        preview: t.preview,
        text: t.text,
        timestamp: t.timestamp,
        source: t.source,
        isLoaded,
      };
    });
  }
  return (fallbackUserBlocks ?? []).map((b, idx) => {
    const oneLine = b.text.replace(/\s+/g, ' ').trim();
    return {
      id: b.id,
      turnNumber: idx + 1,
      preview: oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine || '[附件消息]',
      text: b.text,
      timestamp: b.timestamp,
      source: 'live',
      isLoaded: true,
    };
  });
}
