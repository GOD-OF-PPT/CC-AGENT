import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useConfirmArm, useKeyedConfirmArm } from '../../../components/ui/ConfirmArm';
import { AlertCircleIcon, ChevronDownIcon, ChevronUpIcon, CloseIcon, PlayIcon, ZapIcon } from '../../../components/ui/icons';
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
  const isTouch = useIsMobileTouch(860);
  const [trayCollapsed, setTrayCollapsed] = useState(() => isTouch);
  const [editDraft, setEditDraft] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const clearConfirm = useConfirmArm(3500);
  const deleteConfirm = useKeyedConfirmArm(3500);
  const seededEditIdRef = useRef<string | null>(null);
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const effectiveThreshold = isTouch ? 1 : COLLAPSE_THRESHOLD;

  useEffect(() => {
    setTrayCollapsed(isTouch);
  }, [isTouch]);

  useEffect(() => {
    if (!listRef.current) return;
    return attachTouchScrollGuard(listRef.current, { allowSelfVerticalScroll: true });
  }, [items.length]);

  const hasPausedQueue = items.some((item) => item.status === 'paused');

  // Auto-open collapsed tray when user starts editing or queue pauses
  useEffect(() => {
    if (editingItemId || hasPausedQueue) {
      setTrayCollapsed(false);
    }
  }, [editingItemId, hasPausedQueue]);

  // Seed editDraft ONLY when switching into a new editingItemId (never overwrite unsaved edits when
  // another queue item finishes/enqueues while editing).
  useEffect(() => {
    if (!editingItemId) {
      seededEditIdRef.current = null;
      setEditDraft('');
      setEditError(null);
      return;
    }
    const idx = items.findIndex((x) => x.id === editingItemId);
    if (idx === -1) {
      seededEditIdRef.current = null;
      setEditError(null);
      onStartEdit(null);
      return;
    }
    if (idx >= effectiveThreshold) {
      setExpanded(true);
    }
    if (seededEditIdRef.current !== editingItemId) {
      seededEditIdRef.current = editingItemId;
      setEditDraft(items[idx]!.prompt);
      setEditError(null);
      if (isFinePointerDevice()) {
        window.setTimeout(() => {
          const el = editTextareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
            el.scrollIntoView?.({ block: 'nearest' });
          }
        }, 0);
      }
    }
  }, [editingItemId, items, effectiveThreshold, onStartEdit]);

  // Auto-resize inline editor textarea and keep Save/Cancel visible in list
  useLayoutEffect(() => {
    const el = editTextareaRef.current;
    if (!editingItemId || !el) return;
    el.style.height = 'auto';
    const nextH = Math.min(160, Math.max(44, el.scrollHeight));
    el.style.height = `${nextH}px`;
    el.closest('.v3-queue-row')?.scrollIntoView?.({ block: 'nearest' });
  }, [editingItemId, editDraft]);

  if (items.length === 0) return null;

  const isCollapsedBar = trayCollapsed && !editingItemId && !hasPausedQueue;
  const hiddenCount = !expanded && items.length > effectiveThreshold ? items.length - effectiveThreshold : 0;
  const visibleItems = hiddenCount > 0 ? items.slice(0, effectiveThreshold) : items;

  async function commitSave(itemId: string) {
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    setSavingId(itemId);
    setEditError(null);
    try {
      await onSaveEdit(itemId, trimmed);
      seededEditIdRef.current = null;
      onStartEdit(null);
    } catch (err) {
      setEditError(err instanceof Error ? err.message : '保存失败，请重试');
    } finally {
      setSavingId(null);
    }
  }

  if (isCollapsedBar) {
    const firstPreview = items[0]?.prompt.trim() ?? '';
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
          <span className="v3-queue-collapse-badge mono">队列 {items.length}</span>
          <span className="v3-queue-collapse-preview">
            {firstPreview || `共 ${items.length} 条待发送指令`}
          </span>
          <span className="v3-queue-collapse-cue">
            <span>管理</span>
            <ChevronUpIcon size={12} />
          </span>
        </button>
      </div>
    );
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
              ? `待发送队列 · ${items.length} 条`
              : `待发送队列 · ${items.length} 条（当前回合结束后按序下发 · ⌥↑ 编辑末条）`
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
            className={`cc-mini-btn ${clearConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
            disabled={busy}
            title="清空队列中全部待发指令（双击确认，Esc 取消）"
            onClick={() => clearConfirm.trigger(() => onClearAll())}
          >
            {clearConfirm.armed ? `确认清空 (${items.length})？` : '清空队列'}
          </button>
          {!hasPausedQueue && !editingItemId && (
            <button
              type="button"
              className="cc-mini-btn v3-queue-fold-btn"
              aria-expanded={true}
              aria-label="收起排队队列"
              title="收起为单行队列条"
              onClick={() => setTrayCollapsed(true)}
            >
              <ChevronDownIcon size={12} />
            </button>
          )}
        </div>
      </div>

      <div ref={listRef} className={`v3-queue-list ${editingItemId ? 'has-editing' : ''}`}>
        {visibleItems.map((item, idx) => {
          const isEditing = editingItemId === item.id;
          const isPreviewExpanded = expandedItemId === item.id;
          const isDeleteArmed = deleteConfirm.armedKey === item.id;
          return (
            <div key={item.id} className={`v3-queue-row ${isEditing ? 'is-editing' : ''} ${isPreviewExpanded ? 'is-preview-expanded' : ''}`}>
              <span className="v3-queue-idx mono">#{idx + 1}</span>
              {isEditing ? (
                <div className="v3-queue-inline-editor">
                  <textarea
                    ref={editTextareaRef}
                    className="v3-queue-inline-textarea"
                    rows={2}
                    value={editDraft}
                    onChange={(e) => {
                      setEditDraft(e.target.value);
                      if (editError) setEditError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                        e.preventDefault();
                        e.stopPropagation();
                        void commitSave(item.id);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        seededEditIdRef.current = null;
                        setEditError(null);
                        onStartEdit(null);
                      }
                    }}
                  />
                  {editError && (
                    <div className="v3-queue-inline-error" role="alert">
                      {editError}
                    </div>
                  )}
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
                      onClick={() => {
                        seededEditIdRef.current = null;
                        setEditError(null);
                        onStartEdit(null);
                      }}
                    >
                      {isTouch ? '取消' : '取消 (Esc)'}
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <span
                    className={`v3-queue-text ${isPreviewExpanded ? 'is-expanded' : ''}`}
                    title={item.prompt}
                    role={isTouch ? 'button' : undefined}
                    tabIndex={isTouch ? 0 : undefined}
                    onClick={() => {
                      if (isTouch) {
                        setExpandedItemId((cur) => (cur === item.id ? null : item.id));
                      }
                    }}
                    onKeyDown={(e) => {
                      if (isTouch && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        setExpandedItemId((cur) => (cur === item.id ? null : item.id));
                      }
                    }}
                  >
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
                        flushSync(() => {
                          seededEditIdRef.current = item.id;
                          setEditDraft(item.prompt);
                          setEditError(null);
                          onStartEdit(item.id);
                        });
                        const el = editTextareaRef.current;
                        if (el) {
                          el.focus();
                          el.setSelectionRange(el.value.length, el.value.length);
                          el.closest('.v3-queue-row')?.scrollIntoView?.({ block: 'nearest' });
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
                      className={`cc-mini-btn ${isDeleteArmed ? 'v3-inline-confirm-danger' : ''}`}
                      disabled={busy}
                      title={isDeleteArmed ? '再次点击确认移除（Esc 取消）' : '移除该排队指令'}
                      aria-label={isDeleteArmed ? `确认移除第 ${idx + 1} 条` : `移除第 ${idx + 1} 条`}
                      onClick={() => deleteConfirm.trigger(item.id, () => onDelete(item.id))}
                    >
                      {isDeleteArmed ? '确认删？' : <CloseIcon size={11} />}
                    </button>
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>

      {items.length > effectiveThreshold && (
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
