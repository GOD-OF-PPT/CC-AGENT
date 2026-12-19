import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { AlertCircleIcon, CloseIcon, PlayIcon, ZapIcon } from '../../../components/ui/icons';
import type { ThreadQueueItem } from '../../../lib/api';
import {
  attachTouchScrollGuard,
  isFinePointerDevice,
  useIsMobileTouch,
} from '../../../lib/mobileTouch';

const COLLAPSE_THRESHOLD = 3;

export interface QueueTrayProps {
  items: ThreadQueueItem[];
  busy: boolean;
  editingItemId: string | null;
  onStartEdit: (itemId: string | null) => void;
  onSaveEdit: (itemId: string, nextPrompt: string) => Promise<void>;
  onReorder: (index: number, direction: 'up' | 'down') => Promise<void>;
  onMergeAll: () => Promise<void>;
  onClearAll: () => Promise<void>;
  onPromote: (itemId: string) => Promise<void>;
  onDelete: (itemId: string) => Promise<void>;
  onResume: () => Promise<void>;
}

export function QueueTray({
  items,
  busy,
  editingItemId,
  onStartEdit,
  onSaveEdit,
  onReorder,
  onMergeAll,
  onClearAll,
  onPromote,
  onDelete,
  onResume,
}: QueueTrayProps) {
  const [expanded, setExpanded] = useState(false);
  const [editDraft, setEditDraft] = useState('');
  const [savingId, setSavingId] = useState<string | null>(null);
  const [confirmClearArm, setConfirmClearArm] = useState(false);
  const clearConfirmTimerRef = useRef<number | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const isTouch = useIsMobileTouch(860);

  useEffect(() => {
    if (!listRef.current) return;
    return attachTouchScrollGuard(listRef.current, { allowSelfVerticalScroll: true });
  }, [items.length]);

  useEffect(() => {
    return () => {
      if (clearConfirmTimerRef.current !== null) {
        window.clearTimeout(clearConfirmTimerRef.current);
      }
    };
  }, []);

  const hasPausedQueue = items.some((item) => item.status === 'paused');

  // When editingItemId changes, seed draft from item and auto-expand if hidden
  useEffect(() => {
    if (!editingItemId) {
      setEditDraft('');
      return;
    }
    const idx = items.findIndex((x) => x.id === editingItemId);
    if (idx === -1) {
      onStartEdit(null);
      return;
    }
    if (idx >= COLLAPSE_THRESHOLD) {
      setExpanded(true);
    }
    setEditDraft(items[idx]!.prompt);
    if (isFinePointerDevice()) {
      window.setTimeout(() => {
        const el = editTextareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      }, 0);
    }
  }, [editingItemId, items.length]);

  if (items.length === 0) return null;

  const effectiveThreshold = isTouch ? 1 : COLLAPSE_THRESHOLD;
  const hiddenCount = !expanded && items.length > effectiveThreshold ? items.length - effectiveThreshold : 0;
  const visibleItems = hiddenCount > 0 ? items.slice(0, effectiveThreshold) : items;

  async function commitSave(itemId: string) {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    setSavingId(itemId);
    try {
      await onSaveEdit(itemId, trimmed);
      onStartEdit(null);
    } finally {
      setSavingId(null);
    }
  }

  return (
    <div className={`v3-queue-tray ${hasPausedQueue ? 'is-paused' : ''}`} aria-label="后续指令排队队列">
      <div className="v3-queue-head">
        <span className="v3-queue-title">
          {hasPausedQueue ? (
            <>
              <AlertCircleIcon size={12} /> 队列已暂停（共 {items.length} 条 · 前序回合出错/中断保护）
            </>
          ) : (
            isTouch
              ? `待发送队列 · ${items.length} 条（当前回合结束后按序下发）`
              : `待发送队列 · ${items.length} 条（当前回合结束后自动按序下发 · ⌥↑ 行内编辑末条）`
          )}
        </span>
        <div className="v3-queue-head-actions">
          {hasPausedQueue && (
            <button
              type="button"
              className="cc-mini-btn v3-queue-resume-btn"
              disabled={busy}
              onClick={() => void onResume()}
            >
              <PlayIcon size={10} /> 继续发送
            </button>
          )}
          {items.length >= 2 && (
            <button
              type="button"
              className="cc-mini-btn"
              disabled={busy}
              title="将队列中所有待发指令合并为一条"
              onClick={() => void onMergeAll()}
            >
              合并全部
            </button>
          )}
          <button
            type="button"
            className={`cc-mini-btn ${confirmClearArm ? 'v3-inline-confirm-danger' : ''}`}
            disabled={busy}
            title="清空队列中全部待发指令（双击确认，无需弹窗）"
            onClick={() => {
              if (!confirmClearArm) {
                setConfirmClearArm(true);
                if (clearConfirmTimerRef.current !== null) {
                  window.clearTimeout(clearConfirmTimerRef.current);
                }
                clearConfirmTimerRef.current = window.setTimeout(() => {
                  setConfirmClearArm(false);
                  clearConfirmTimerRef.current = null;
                }, 3500);
                return;
              }
              if (clearConfirmTimerRef.current !== null) {
                window.clearTimeout(clearConfirmTimerRef.current);
                clearConfirmTimerRef.current = null;
              }
              setConfirmClearArm(false);
              void onClearAll();
            }}
          >
            {confirmClearArm ? `确认清空 (${items.length})？` : '清空队列'}
          </button>
        </div>
      </div>

      <div ref={listRef} className="v3-queue-list">
        {visibleItems.map((item, idx) => {
          const isEditing = editingItemId === item.id;
          return (
            <div key={item.id} className={`v3-queue-row ${isEditing ? 'is-editing' : ''}`}>
              <span className="v3-queue-idx mono">#{idx + 1}</span>
              {isEditing ? (
                <div className="v3-queue-inline-editor">
                  <textarea
                    ref={editTextareaRef}
                    className="v3-queue-inline-textarea"
                    rows={2}
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void commitSave(item.id);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        onStartEdit(null);
                      }
                    }}
                  />
                  <div className="v3-queue-inline-editor-actions">
                    <button
                      type="button"
                      className="cc-mini-btn v3-steer-mini-btn"
                      disabled={savingId === item.id || !editDraft.trim()}
                      onClick={() => void commitSave(item.id)}
                    >
                      {savingId === item.id ? '保存中…' : isTouch ? '保存' : '保存 (⌘⏎)'}
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={savingId === item.id}
                      onClick={() => onStartEdit(null)}
                    >
                      {isTouch ? '取消' : '取消 (Esc)'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <span className="v3-queue-text" title={item.prompt}>
                    {item.prompt}
                  </span>
                  {Array.isArray(item.chips) && item.chips.length > 0 && (
                    <span className="v3-queue-chips mono">+{item.chips.length} 引用</span>
                  )}
                  <div className="v3-queue-actions">
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={busy || idx === 0}
                      title="上移队列顺序"
                      aria-label={`上移第 ${idx + 1} 条`}
                      onClick={() => void onReorder(idx, 'up')}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={busy || idx === items.length - 1}
                      title="下移队列顺序"
                      aria-label={`下移第 ${idx + 1} 条`}
                      onClick={() => void onReorder(idx, 'down')}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={busy}
                      title="行内编辑（不覆盖主输入框草稿，快捷键 ⌥↑）"
                      onClick={() => {
                        flushSync(() => onStartEdit(item.id));
                        const el = editTextareaRef.current;
                        if (el) {
                          el.focus();
                          el.setSelectionRange(el.value.length, el.value.length);
                        }
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn v3-steer-mini-btn"
                      disabled={busy}
                      title="立即插队作为 Steer 纠偏指令发送"
                      onClick={() => void onPromote(item.id)}
                    >
                      <ZapIcon size={11} /> 插队 Steer
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={busy}
                      title="移除该排队指令"
                      aria-label={`移除第 ${idx + 1} 条`}
                      onClick={() => void onDelete(item.id)}
                    >
                      <CloseIcon size={11} />
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>

      {items.length > COLLAPSE_THRESHOLD && (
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
