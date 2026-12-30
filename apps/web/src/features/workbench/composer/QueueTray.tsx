import { useConfirmArm, useKeyedConfirmArm } from '../../../components/ui/ConfirmArm';
import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircleIcon,
  ArchiveIcon,
  MoreHorizontalIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  CloseIcon,
  EditPenIcon,
  PlayIcon,
  StopSquareIcon,
  ZapIcon,
} from '../../../components/ui/icons';
import type { HostItem, QueuePromotionIntent, SteerIntent, ThreadQueueItem } from '../../../lib/api';
import { attachTouchScrollGuard, useIsMobileTouch } from '../../../lib/mobileTouch';
import { formatShortcutForOs } from '../../../lib/shortcuts';
import { formatUiError } from '../../../lib/uiError';

const COLLAPSE_THRESHOLD = 3;

export interface QueueSyncRecord {
  revision: number | null;
  epoch: number;
  items: ThreadQueueItem[] | null;
}

/** Extracts a non-negative integer queue revision from REST/WS payloads when present. */
export function readQueueRevision(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as { queueRevision?: unknown; revision?: unknown };
  const raw = typeof obj.queueRevision === 'number' ? obj.queueRevision : obj.revision;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null;
  return Math.floor(raw);
}

/** Returns a shallow clone carrying (or stripping) queueRevision without mutating the source object. */
export function attachQueueRevision<T extends object>(obj: T, revision: number | null): T {
  if (revision === null) {
    if (!('queueRevision' in obj)) return obj;
    const copy = { ...(obj as Record<string, unknown>) };
    delete copy.queueRevision;
    return copy as T;
  }
  if ((obj as { queueRevision?: unknown }).queueRevision === revision) {
    return obj;
  }
  return { ...obj, queueRevision: revision } as T;
}

export function areQueueItemsEqual(
  prev: readonly ThreadQueueItem[],
  next: readonly ThreadQueueItem[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i]!;
    const b = next[i]!;
    const aChips = Array.isArray(a.chips) ? a.chips : [];
    const bChips = Array.isArray(b.chips) ? b.chips : [];
    if (
      a.id !== b.id ||
      a.position !== b.position ||
      a.status !== b.status ||
      a.canCloseUnconfirmed !== b.canCloseUnconfirmed ||
      a.prompt !== b.prompt ||
      (a.attachmentCount ?? 0) !== (b.attachmentCount ?? 0) ||
      aChips.length !== bChips.length ||
      aChips.some(
        (ch, ci) =>
          ch.id !== bChips[ci]?.id ||
          ch.label !== bChips[ci]?.label ||
          ch.value !== bChips[ci]?.value,
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Reconciles an authoritative queue push (WS `thread.queue.updated`) or confirmed REST mutation response
 * against the highest known per-task revision, dropping stale out-of-order snapshots.
 */
export function reconcileQueueMutationSnapshot(
  current: QueueSyncRecord | undefined,
  incomingItems: ThreadQueueItem[],
  incomingRevision: number | null,
): { accepted: boolean; record: QueueSyncRecord } {
  const cur: QueueSyncRecord = current ?? { revision: null, epoch: 0, items: null };
  if (incomingRevision !== null && cur.revision !== null) {
    if (incomingRevision < cur.revision) {
      return { accepted: false, record: cur };
    }
    if (incomingRevision === cur.revision && cur.items !== null && areQueueItemsEqual(cur.items, incomingItems)) {
      return { accepted: true, record: cur };
    }
    return {
      accepted: true,
      record: {
        revision: incomingRevision,
        epoch: cur.epoch + 1,
        items: incomingItems,
      },
    };
  }
  if (incomingRevision !== null) {
    return {
      accepted: true,
      record: {
        revision: incomingRevision,
        epoch: cur.epoch + 1,
        items: incomingItems,
      },
    };
  }
  return {
    accepted: true,
    record: {
      revision: cur.revision,
      epoch: cur.epoch + 1,
      items: incomingItems,
    },
  };
}

/**
 * Reconciles an asynchronous `tasksApi.detail()` snapshot started at `reqEpoch`:
 * - When server revisions are present, strictly newer revisions always win (including WSS reconnect),
 *   while strictly older revisions are rejected even if no local epoch bump occurred yet.
 * - Falls back cleanly to request-epoch protection for versionless legacy payloads.
 */
export function reconcileQueueDetailSnapshot(
  current: QueueSyncRecord | undefined,
  reqEpoch: number,
  incomingItems: ThreadQueueItem[],
  incomingRevision: number | null,
): {
  accepted: boolean;
  record: QueueSyncRecord;
  items: ThreadQueueItem[];
  revision: number | null;
} {
  const cur: QueueSyncRecord = current ?? { revision: null, epoch: 0, items: null };
  if (incomingRevision !== null && cur.revision !== null) {
    if (incomingRevision < cur.revision) {
      const items = cur.items ?? incomingItems;
      return { accepted: false, record: cur, items, revision: cur.revision };
    }
    if (incomingRevision > cur.revision) {
      const record: QueueSyncRecord = {
        revision: incomingRevision,
        epoch: cur.epoch + 1,
        items: incomingItems,
      };
      return { accepted: true, record, items: incomingItems, revision: incomingRevision };
    }
    // Same revision: preserve any versionless local mutation made while this detail was in flight
    if (cur.epoch !== reqEpoch && cur.items !== null) {
      return { accepted: false, record: cur, items: cur.items, revision: cur.revision };
    }
    const items =
      cur.items !== null && areQueueItemsEqual(cur.items, incomingItems) ? cur.items : incomingItems;
    const record: QueueSyncRecord =
      cur.items === items ? cur : { revision: incomingRevision, epoch: cur.epoch, items };
    return { accepted: true, record, items, revision: incomingRevision };
  }
  if (incomingRevision !== null) {
    if (cur.epoch !== reqEpoch && cur.items !== null) {
      return { accepted: false, record: cur, items: cur.items, revision: null };
    }
    const record: QueueSyncRecord = {
      revision: incomingRevision,
      epoch: cur.epoch + 1,
      items: incomingItems,
    };
    return { accepted: true, record, items: incomingItems, revision: incomingRevision };
  }
  if (cur.epoch !== reqEpoch && cur.items !== null) {
    return { accepted: false, record: cur, items: cur.items, revision: cur.revision };
  }
  const items =
    cur.items !== null && areQueueItemsEqual(cur.items, incomingItems) ? cur.items : incomingItems;
  const record: QueueSyncRecord = {
    revision: cur.revision,
    epoch: cur.epoch,
    items,
  };
  return { accepted: true, record, items, revision: cur.revision };
}

export function isSystemQueueItem(item: Pick<ThreadQueueItem, 'prompt'>): boolean {
  const p = item.prompt.trimStart();
  return (
    p.startsWith('[SUBTASK_EVENT]') ||
    p.startsWith('[CROSS_SESSION') ||
    p.startsWith('[ACCEPTANCE_')
  );
}

/** Slash commands that must wait for the current turn to settle instead of steering mid-turn. */
export function isNonSteerableSlashPrompt(prompt: string): boolean {
  return /^[/／](?:compact|clear|fork|review|context|init)(?:\s|$)/i.test(prompt.trimStart());
}

export function getQueueSteerIntent(
  host: HostItem | null | undefined,
  harness: HarnessKind,
): SteerIntent | null {
  if (!host?.online) return null;
  const cli = host.clis?.find((entry) => entry.kind === harness);
  if (cli?.installed === false) return null;
  const adapterSteers = cli?.capabilities?.activeSteer ?? (harness === 'codex');
  if (!adapterSteers) return 'interrupt_and_resume';
  return host.capabilities?.includes('session.steer') &&
    host.capabilities.includes('session.steer.native_only')
    ? 'native_only'
    : null;
}

export interface QueueTrayProps {
  items: ThreadQueueItem[];
  busy: boolean;
  isRunning?: boolean;
  isWaitingApproval?: boolean;
  runningSteerIntent?: SteerIntent | null;
  hostOffline?: boolean;
  offline?: boolean;
  editingItemId: string | null;
  onEditInComposer: (item: ThreadQueueItem) => void;
  onCancelEdit?: () => void;
  onReorderIds: (orderedIds: string[]) => Promise<void> | void;
  onMergeAll: () => Promise<void>;
  onClearAll: () => Promise<void>;
  onPromote: (itemId: string, intent: QueuePromotionIntent) => Promise<void>;
  onCloseUnconfirmed?: (itemId: string) => Promise<void>;
  onDelete: (itemId: string) => Promise<void>;
  onResume: () => Promise<void>;
  undoCount?: number;
  onUndoRemove?: () => Promise<void> | void;
}

function QueueActionsDisclosure({ label, toggle, children }: {
  label: string;
  toggle: ReactNode;
  children: ReactNode;
}) {
  return (
    <details className="v3-queue-disclosure" onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229 ||
          !event.currentTarget.open) return;
      event.stopPropagation();
      event.preventDefault();
      event.currentTarget.open = false;
      event.currentTarget.querySelector('summary')?.focus();
    }}>
      <summary aria-label={label} className="cc-mini-btn">{toggle}</summary>
      <div className="v3-queue-disclosure-actions">{children}</div>
    </details>
  );
}

export function QueueTray({
  items,
  busy,
  isRunning = true,
  isWaitingApproval = false,
  runningSteerIntent = 'native_only',
  hostOffline = false,
  offline = false,
  editingItemId,
  onEditInComposer,
  onReorderIds,
  onMergeAll,
  onClearAll,
  onPromote,
  onCloseUnconfirmed,
  onDelete,
  onResume,
  undoCount = 0,
  onUndoRemove,
}: QueueTrayProps) {
  const supportsNativeSteer = runningSteerIntent === 'native_only';
  const interruptSendConfirm = useConfirmArm();
  const closeUnconfirmedConfirm = useKeyedConfirmArm();
  const [interruptItemId, setInterruptItemId] = useState<string | null>(null);
  const actionLockRef = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const isTouch = useIsMobileTouch(860);
  const [trayCollapsed, setTrayCollapsed] = useState(() => isTouch);
  const [trayError, setTrayError] = useState<string | null>(null);
  const [actionBusyKey, setActionBusyKey] = useState<string | null>(null);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [dragItemId, setDragItemId] = useState<string | null>(null);
  const [dragOverItemId, setDragOverItemId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const effectiveThreshold = isTouch ? items.length : COLLAPSE_THRESHOLD;
  const userItems = items.filter((item) => !isSystemQueueItem(item));
  const pausedSystemItems = items.filter(
    (item) => isSystemQueueItem(item) && item.status === 'paused',
  );
  const manageableCount = userItems.filter((item) => item.status !== 'promotion_pending').length;
  const confirmedCount = userItems.filter((item) => !item.id.startsWith('opt_q_')).length;
  const hasUnconfirmed = confirmedCount !== userItems.length;
  const pendingPromotion = userItems.some((item) => item.status === 'promotion_pending');
  const queueHint = pendingPromotion ? '有消息待核对'
    : isWaitingApproval ? '等待审批' : hostOffline ? '等待宿主机' : '按顺序发送';
  const localBusy = offline || actionBusyKey !== null || hasUnconfirmed;
  const dispatchBusy = busy || localBusy || hostOffline || isWaitingApproval;
  const hasPausedQueue =
    userItems.some((item) => item.status === 'paused') || pausedSystemItems.length > 0;
  const hasUndo = undoCount > 0 && Boolean(onUndoRemove);
  const isCollapsedBar =
    trayCollapsed && !editingItemId && !hasPausedQueue && !trayError && !hasUndo;
  const hasQueueList = userItems.length > 0 && !isCollapsedBar;

  useEffect(() => {
    setTrayCollapsed(isTouch);
  }, [isTouch]);

  useEffect(() => {
    if (!hasQueueList || !listRef.current) return;
    return attachTouchScrollGuard(listRef.current, { allowSelfVerticalScroll: true });
  }, [hasQueueList, userItems.length]);

  // Auto-open collapsed tray and expand list when editing an item or when queue pauses
  useEffect(() => {
    if (editingItemId || hasPausedQueue) {
      setTrayCollapsed(false);
    }
    if (editingItemId) {
      const idx = userItems.findIndex((x) => x.id === editingItemId);
      if (idx >= effectiveThreshold) {
        setExpanded(true);
      }
    }
  }, [editingItemId, hasPausedQueue, userItems, effectiveThreshold]);

  useEffect(() => {
    if (!editingItemId) return;
    const row = Array.from(listRef.current?.querySelectorAll<HTMLElement>('[data-queue-id]') ?? [])
      .find((element) => element.dataset.queueId === editingItemId);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [editingItemId, hasQueueList, expanded]);

  async function runQueueAction(
    key: string,
    fn: () => Promise<void> | void,
    fallbackErr: string,
    opts?: { requiresSessionIdle?: boolean },
  ) {
    if (actionLockRef.current || localBusy || (opts?.requiresSessionIdle && dispatchBusy)) return;
    actionLockRef.current = true;
    setActionBusyKey(key);
    setTrayError(null);
    try {
      await fn();
    } catch (err) {
      setTrayError(formatUiError(err, fallbackErr));
    } finally {
      actionLockRef.current = false;
      setActionBusyKey(null);
    }
  }

  function moveItem(fromIndex: number, toIndex: number, focusMovedGrip = false) {
    if (localBusy || userItems[fromIndex]?.status === 'promotion_pending' ||
        userItems[toIndex]?.status === 'promotion_pending') return;
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= userItems.length ||
      toIndex >= userItems.length
    ) {
      return;
    }
    const next = [...userItems];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    const movedId = moved.id;
    if (toIndex >= effectiveThreshold && !expanded) {
      setExpanded(true);
    }
    void runQueueAction(
      `reorder:${movedId}`,
      () => onReorderIds(next.map((x) => x.id)),
      '调整队列顺序失败',
    ).then(() => {
      if (!focusMovedGrip) return;
      window.requestAnimationFrame(() => {
        const rows = listRef.current?.querySelectorAll<HTMLElement>('.v3-queue-row');
        const targetRow = rows
          ? Array.from(rows).find((row) => row.dataset.queueId === movedId)
          : null;
        targetRow?.querySelector<HTMLButtonElement>('button.v3-queue-grip')?.focus();
      });
    });
  }

  if (userItems.length === 0 && pausedSystemItems.length === 0) {
    if (!hasUndo) return null;
    return (
      <div className="v3-queue-tray is-undo-only" aria-label="后续指令排队队列" role="status">
        <div className="v3-queue-head">
          <span className="v3-queue-title">
            <span className="v3-queue-dot is-muted" aria-hidden="true" />
            <span>已从待发队列移除 {undoCount} 条指令</span>
          </span>
          <div className="v3-queue-head-actions">
            <button
              type="button"
              className="cc-mini-btn v3-queue-undo-btn"
              disabled={localBusy}
              onClick={() =>
                void runQueueAction('undo', () => onUndoRemove?.(), '撤销移除失败')
              }
            >
              {actionBusyKey === 'undo' ? '恢复中…' : `撤销 (${undoCount})`}
            </button>
          </div>
        </div>
        {trayError && (
          <div
            className="v3-queue-inline-error"
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '4px 10px',
            }}
          >
            <span>{trayError}</span>
            <button
              type="button"
              className="cc-mini-btn"
              aria-label="关闭队列错误"
              onClick={() => setTrayError(null)}
            >
              <CloseIcon size={10} />
            </button>
          </div>
        )}
      </div>
    );
  }

  if (userItems.length === 0 && pausedSystemItems.length > 0) {
    return (
      <div className="v3-queue-tray is-paused" aria-label="后续指令排队队列">
        <div className="v3-queue-head">
          <span className="v3-queue-title">
            <AlertCircleIcon size={12} /> 队列已暂停（{pausedSystemItems.length} 条子任务/系统回执待续接 · 前序回合出错/中断保护）
          </span>
          <div className="v3-queue-head-actions">
            {hasUndo && (
              <button
                type="button"
                className="cc-mini-btn v3-queue-undo-btn"
                disabled={localBusy}
                onClick={() =>
                  void runQueueAction('undo', () => onUndoRemove?.(), '撤销移除失败')
                }
              >
                {actionBusyKey === 'undo' ? '恢复中…' : `撤销 (${undoCount})`}
              </button>
            )}
            <button
              type="button"
              className="cc-mini-btn v3-queue-resume-btn"
              disabled={dispatchBusy}
              onClick={() =>
                void runQueueAction('resume', onResume, '恢复队列发送失败', {
                  requiresSessionIdle: true,
                })
              }
            >
              <PlayIcon size={10} /> {actionBusyKey === 'resume' ? '恢复中…' : '继续发送'}
            </button>
          </div>
        </div>
        {trayError && (
          <div
            className="v3-queue-inline-error"
            role="alert"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '4px 10px',
            }}
          >
            <span>{trayError}</span>
            <button
              type="button"
              className="cc-mini-btn"
              aria-label="关闭队列错误"
              onClick={() => setTrayError(null)}
            >
              <CloseIcon size={10} />
            </button>
          </div>
        )}
      </div>
    );
  }

  const hiddenCount =
    !expanded && userItems.length > effectiveThreshold
      ? userItems.length - effectiveThreshold
      : 0;
  const visibleItems = hiddenCount > 0 ? userItems.slice(0, effectiveThreshold) : userItems;

  if (isCollapsedBar) {
    return (
      <div className="v3-queue-tray is-collapsed-bar" aria-label="后续指令排队队列">
        <button
          type="button"
          className="v3-queue-collapse-summary"
          aria-expanded={false}
          onClick={() => {
            setTrayCollapsed(false);
            if (isTouch) setExpanded(true);
          }}
        >
          <span className="v3-queue-collapse-badge mono">
            <ArchiveIcon size={13} /> 排队 {confirmedCount}{hasUnconfirmed && ' · 待确认'}
          </span>
          <span className="v3-queue-collapse-preview">
            {queueHint}
          </span>
          <span className="v3-queue-collapse-cue">
            <span>管理</span>
            <ChevronUpIcon size={12} />
          </span>
        </button>
      </div>
    );
  }

  const editShortcut = formatShortcutForOs('⌥↑');
  const headSteerShortcut = formatShortcutForOs('⌘⇧⏎');
  const emptySteerShortcut = formatShortcutForOs('⌘⏎');
  const showClearAllInHeader = manageableCount >= 2 || hasPausedQueue;
  const canFoldHeader = !hasPausedQueue && !editingItemId;

  return (
    <div
      className={`v3-queue-tray ${hasPausedQueue ? 'is-paused' : ''}`}
      aria-label="后续指令排队队列"
    >
      <div className="v3-queue-head">
        {canFoldHeader ? (
          <button
            type="button"
            className="v3-queue-head-toggle v3-queue-title"
            aria-expanded={true}
            aria-label="收起排队队列"
            title="点击收起为单行队列条"
            onClick={() => setTrayCollapsed(true)}
          >
            <ArchiveIcon size={13} />
            <span className="v3-queue-title-main">排队 {confirmedCount}</span>
            <span className="v3-queue-sub">{hasUnconfirmed ? "排队确认中…" : queueHint}</span>
            <ChevronDownIcon size={11} className="v3-queue-head-chev" />
          </button>
        ) : (
          <span className="v3-queue-title">
            {hasPausedQueue ? (
              <>
                <AlertCircleIcon size={12} />
                <span>
                  队列已暂停 · {userItems.length} 条
                  {pausedSystemItems.length > 0
                    ? ` + ${pausedSystemItems.length} 条系统回执`
                    : ''}
                </span>
              </>
            ) : (
              <>
                <ArchiveIcon size={13} />
                <span className="v3-queue-title-main">排队 {confirmedCount}</span>
              </>
            )}
          </span>
        )}
        <div className="v3-queue-head-actions">
          {hasUndo && (
            <button
              type="button"
              className="cc-mini-btn v3-queue-undo-btn"
              disabled={localBusy}
              title="撤销刚移除的排队指令"
              onClick={() =>
                void runQueueAction('undo', () => onUndoRemove?.(), '撤销移除失败')
              }
            >
              {actionBusyKey === 'undo' ? '恢复中…' : `撤销 (${undoCount})`}
            </button>
          )}
          {hasPausedQueue && (
            <button
              type="button"
              className="cc-mini-btn v3-queue-resume-btn"
              disabled={dispatchBusy}
              onClick={() =>
                void runQueueAction('resume', onResume, '恢复队列发送失败', {
                  requiresSessionIdle: true,
                })
              }
            >
              <PlayIcon size={10} /> {actionBusyKey === 'resume' ? '恢复中…' : '继续发送'}
            </button>
          )}
          {(manageableCount >= 2 || showClearAllInHeader) && (
            <QueueActionsDisclosure label="管理队列" toggle="管理">
          {manageableCount >= 2 && (
            <button
              type="button"
              className="cc-mini-btn"
              disabled={localBusy}
              title={`将全部 ${manageableCount} 条排队指令合并为 1 条`}
              onClick={() =>
                void runQueueAction('merge', onMergeAll, '合并队列指令失败')
              }
            >
              {actionBusyKey === 'merge' ? '合并中…' : '合并'}
            </button>
          )}
          {showClearAllInHeader && (
            <button
              type="button"
              className="cc-mini-btn"
              disabled={localBusy}
              title="清空队列中全部待发指令（可一键撤销）"
              onClick={() =>
                void runQueueAction('clear', onClearAll, '清空排队队列失败')
              }
            >
              {actionBusyKey === 'clear' ? '清空中…' : '清空队列'}
            </button>
          )}
            </QueueActionsDisclosure>
          )}
        </div>
      </div>

      {trayError && (
        <div
          className="v3-queue-inline-error"
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '4px 10px',
          }}
        >
          <span>{trayError}</span>
          <button
            type="button"
            className="cc-mini-btn"
            aria-label="关闭队列错误"
            onClick={() => setTrayError(null)}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      )}

      <div ref={listRef} className="v3-queue-list">
        {visibleItems.map((item, idx) => {
          const isEditing = editingItemId === item.id;
          const isPreviewExpanded = expandedItemId === item.id;
          const isExpandableText =
            item.prompt.includes('\n') || item.prompt.length > 68 || isPreviewExpanded;
          const promotionPending = item.status === 'promotion_pending';
          const canDrag = !isTouch && userItems.length > 1 && !promotionPending && !localBusy && !editingItemId;
          const nonSteerableSlash = isRunning && isNonSteerableSlashPrompt(item.prompt);
          const chipTooltip =
            Array.isArray(item.chips) && item.chips.length > 0
              ? item.chips.map((c) => c.label || c.value).join(' · ')
              : undefined;
          const headShortcutHint =
            idx === 0
              ? `（快捷键 ${headSteerShortcut}，或空输入框按 ${emptySteerShortcut}）`
              : '';
          return (
            <div
              key={item.id}
              data-queue-id={item.id}
              draggable={canDrag}
              className={`v3-queue-row ${isEditing ? 'is-editing-slot' : ''} ${
                isPreviewExpanded ? 'is-preview-expanded' : ''
              } ${dragItemId === item.id ? 'is-dragging' : ''} ${
                dragOverItemId === item.id ? 'is-drag-over' : ''
              }`}
              onDragStart={(e) => {
                if (!canDrag) return;
                setDragItemId(item.id);
                if (e.dataTransfer) {
                  e.dataTransfer.effectAllowed = 'move';
                  try {
                    e.dataTransfer.setData('text/plain', item.id);
                  } catch {
                    // ignore restricted drag dataTransfer environments
                  }
                }
              }}
              onDragOver={(e) => {
                if (userItems.length <= 1 || localBusy || editingItemId) return;
                if (dragItemId === item.id) return;
                e.preventDefault();
                if (e.dataTransfer) {
                  e.dataTransfer.dropEffect = 'move';
                }
                if (dragOverItemId !== item.id) {
                  setDragOverItemId(item.id);
                }
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                if (dragOverItemId === item.id) {
                  setDragOverItemId(null);
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                let sourceId = dragItemId;
                if (!sourceId) {
                  try {
                    sourceId = e.dataTransfer?.getData('text/plain') || null;
                  } catch {
                    sourceId = null;
                  }
                }
                setDragItemId(null);
                setDragOverItemId(null);
                if (!sourceId || sourceId === item.id) return;
                const fromIdx = userItems.findIndex((x) => x.id === sourceId);
                const toIdx = userItems.findIndex((x) => x.id === item.id);
                if (fromIdx !== -1 && toIdx !== -1) {
                  moveItem(fromIdx, toIdx);
                }
              }}
              onDragEnd={() => {
                setDragItemId(null);
                setDragOverItemId(null);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
                if (userItems.length <= 1 || localBusy || editingItemId) return;
                if (e.key === 'ArrowUp' && idx > 0) {
                  e.preventDefault();
                  e.stopPropagation();
                  moveItem(idx, idx - 1, true);
                } else if (e.key === 'ArrowDown' && idx < userItems.length - 1) {
                  e.preventDefault();
                  e.stopPropagation();
                  moveItem(idx, idx + 1, true);
                }
              }}
            >
              <span className="v3-queue-lead mono">
                <span className="v3-queue-idx">#{idx + 1}</span>
                {!isTouch && userItems.length > 1 && !promotionPending && !editingItemId && (
                  <button
                    type="button"
                    className="v3-queue-grip"
                    disabled={localBusy}
                    aria-label={`调整第 ${idx + 1} 条排队指令顺序（按 ↑/↓ 移动）`}
                    title="拖动或按 ↑/↓ 调整顺序"
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'ArrowUp') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (idx > 0) moveItem(idx, idx - 1, true);
                      } else if (e.key === 'ArrowDown') {
                        e.preventDefault();
                        e.stopPropagation();
                        if (idx < userItems.length - 1) moveItem(idx, idx + 1, true);
                      }
                    }}
                  >
                    ⋮⋮
                  </button>
                )}
              </span>

              {isExpandableText ? (
                <span
                  className={`v3-queue-text is-expandable ${isPreviewExpanded ? 'is-expanded' : ''}`}
                  title={isPreviewExpanded ? '点击收起全文' : `${item.prompt}\n（点击展开全文）`}
                  role="button"
                  tabIndex={0}
                  aria-expanded={isPreviewExpanded}
                  onClick={() => {
                    setExpandedItemId((cur) => (cur === item.id ? null : item.id));
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setExpandedItemId((cur) => (cur === item.id ? null : item.id));
                    }
                  }}
                >
                  {item.prompt}
                </span>
              ) : (
                <span className="v3-queue-text" title={item.prompt}>
                  {item.prompt}
                </span>
              )}

              {Array.isArray(item.chips) && item.chips.length > 0 && (
                <span className="v3-queue-chips mono" title={chipTooltip}>
                  +{item.chips.length} 引用
                </span>
              )}

              {(item.attachmentCount ?? 0) > 0 && !isEditing && (
                <span className="v3-queue-attachment-count">{item.attachmentCount} 个附件</span>
              )}

              {item.id.startsWith('opt_q_') ? (
                <span className="v3-queue-wait-tag" role="status">待确认</span>
              ) : promotionPending ? (
                <div className="v3-queue-actions">
                  <span className="v3-queue-wait-tag" role="status">接收待核对</span>
                  {item.canCloseUnconfirmed && onCloseUnconfirmed && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label={`关闭第 ${idx + 1} 条待核对记录`}
                      title="核对时间线后关闭，保留接收结果为未知"
                      disabled={localBusy}
                      onClick={() => closeUnconfirmedConfirm.trigger(item.id, () => runQueueAction(
                        `close-unconfirmed:${item.id}`, () => onCloseUnconfirmed(item.id), '关闭待核对记录失败',
                      ))}
                    >
                      {closeUnconfirmedConfirm.armedKey === item.id ? '确认关闭' : '关闭待核对'}
                    </button>
                  )}
                </div>
              ) : isEditing ? (
                <span className="v3-queue-editing-pill">编辑中</span>
              ) : (
                <div className="v3-queue-actions">
                  <button
                    type="button"
                    className="cc-mini-btn v3-queue-edit-btn v3-queue-hover-tool"
                    disabled={localBusy || Boolean(editingItemId)}
                    aria-label={`编辑第 ${idx + 1} 条排队指令`}
                    title={`编辑（输入框开头按 ${editShortcut} 编辑末条）`}
                    onClick={() => onEditInComposer(item)}
                  >
                    <EditPenIcon size={12} />
                  </button>
                  <QueueActionsDisclosure label={`第 ${idx + 1} 条更多操作`} toggle={<MoreHorizontalIcon size={15} />}>
                  {isTouch && userItems.length > 1 && (
                    <>
                      <button
                        type="button"
                        className="cc-mini-btn v3-queue-icon-btn"
                        disabled={localBusy || idx === 0}
                        title={idx === 0 ? '已在队首' : '上移队列顺序'}
                        aria-label={`上移第 ${idx + 1} 条`}
                        onClick={() => moveItem(idx, idx - 1)}
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="cc-mini-btn v3-queue-icon-btn"
                        disabled={localBusy || idx === userItems.length - 1}
                        title={idx === userItems.length - 1 ? '已在队尾' : '下移队列顺序'}
                        aria-label={`下移第 ${idx + 1} 条`}
                        onClick={() => moveItem(idx, idx + 1)}
                      >
                        ↓
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="cc-mini-btn v3-queue-del-btn v3-queue-hover-tool"
                    disabled={localBusy}
                    title="移除该排队指令（可一键撤销）"
                    aria-label={`移除第 ${idx + 1} 条`}
                    onClick={() =>
                      void runQueueAction(
                        `del:${item.id}`,
                        () => onDelete(item.id),
                        '移除排队指令失败',
                      )
                    }
                  >
                    {actionBusyKey === `del:${item.id}` ? '…' : <CloseIcon size={11} />}
                  </button>

                  {nonSteerableSlash ? (
                    idx > 0 ? (
                      <button
                        type="button"
                        className="cc-mini-btn v3-queue-front-btn"
                        disabled={localBusy}
                        aria-label={`将第 ${idx + 1} 条移至队首`}
                        title="斜杠命令需等待当前回合结束后执行，点击移至队首优先运行"
                        onClick={() => moveItem(idx, 0)}
                      >
                        移至队首
                      </button>
                    ) : (
                      <span
                        className="v3-queue-wait-tag"
                        title="斜杠命令将在当前回合结束后优先执行"
                      >
                        回合末执行
                      </span>
                    )
                  ) : (isRunning || isWaitingApproval) && !runningSteerIntent ? (
                    <span className="v3-queue-wait-tag">按序发送</span>
                  ) : isWaitingApproval ? (
                    <button
                      type="button"
                      className={`cc-mini-btn ${
                        supportsNativeSteer ? 'v3-steer-mini-btn' : 'v3-interrupt-send-mini-btn'
                      }`}
                      disabled={true}
                      aria-label={
                        supportsNativeSteer
                          ? `插队发送第 ${idx + 1} 条`
                          : `中断当前回合并发送第 ${idx + 1} 条`
                      }
                      title="当前会话正在等待审批或提问回答，请先处理上方卡片"
                    >
                      {supportsNativeSteer ? <ZapIcon size={11} /> : <StopSquareIcon size={10} />}
                      <span>{supportsNativeSteer ? '插队' : '中断发送'}</span>
                    </button>
                  ) : !isRunning ? (
                    <button
                      type="button"
                      className="cc-mini-btn v3-steer-mini-btn"
                      disabled={dispatchBusy}
                      aria-label={`立即发送第 ${idx + 1} 条`}
                      title={
                        busy && !localBusy
                          ? '当前会话正在下发指令中，请稍候'
                          : `立即作为新回合发送该条消息${headShortcutHint}`
                      }
                      onClick={() =>
                        void runQueueAction(
                          `promote:${item.id}`,
                          () => onPromote(item.id, 'send_when_idle'),
                          '发送排队指令失败',
                          { requiresSessionIdle: true },
                        )
                      }
                    >
                      <PlayIcon size={10} />
                      <span>{actionBusyKey === `promote:${item.id}` ? '发送中…' : '发送'}</span>
                    </button>
                  ) : supportsNativeSteer ? (
                    <button
                      type="button"
                      className="cc-mini-btn v3-steer-mini-btn"
                      disabled={dispatchBusy}
                      aria-label={`插队发送第 ${idx + 1} 条`}
                      title={
                        busy && !localBusy
                          ? '当前会话正在下发指令中，请稍候再插队'
                          : `不中断当前回合，在下一工具节点注入${headShortcutHint}`
                      }
                      onClick={() =>
                        void runQueueAction(
                          `promote:${item.id}`,
                          () => onPromote(item.id, 'native_only'),
                          '插队发送失败',
                          { requiresSessionIdle: true },
                        )
                      }
                    >
                      <ZapIcon size={11} />
                      <span>{actionBusyKey === `promote:${item.id}` ? '插队中…' : '插队'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="cc-mini-btn v3-interrupt-send-mini-btn"
                      disabled={dispatchBusy}
                      aria-label={`中断当前回合并发送第 ${idx + 1} 条`}
                      title={
                        busy && !localBusy
                          ? '当前会话正在下发指令中，请稍候'
                          : `当前引擎不支持回合内无损插队，点击将中断当前回合并立即发送${headShortcutHint}`
                      }
                      onClick={() => {
                        if (interruptItemId !== item.id) {
                          setInterruptItemId(item.id);
                          interruptSendConfirm.arm();
                          return;
                        }
                        interruptSendConfirm.trigger(() => runQueueAction(
                          `promote:${item.id}`,
                          () => onPromote(item.id, 'interrupt_and_resume'),
                          '中断并发送失败',
                          { requiresSessionIdle: true },
                        ));
                      }}
                    >
                      <StopSquareIcon size={10} />
                      <span>
                        {actionBusyKey === `promote:${item.id}` ? '发送中…' : interruptItemId === item.id && interruptSendConfirm.armed ? '确认中断' : '中断发送'}
                      </span>
                    </button>
                  )}
                  </QueueActionsDisclosure>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {userItems.length > effectiveThreshold && !isTouch && (
        <div className="v3-queue-more-bar">
          <button
            type="button"
            className="cc-mini-btn"
            onClick={() => setExpanded((v) => !v)}
          >
            {hiddenCount > 0 ? `还有 ${hiddenCount} 条（展开全部）` : '收起队列'}
          </button>
        </div>
      )}
    </div>
  );
}
