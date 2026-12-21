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
import { formatShortcutForOs } from '../../../lib/shortcuts';
import { formatUiError } from '../../../lib/uiError';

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
  const [trayError, setTrayError] = useState<string | null>(null);
  const [trayNotice, setTrayNotice] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [actionBusyKey, setActionBusyKey] = useState<string | null>(null);
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const clearConfirm = useConfirmArm(3500);
  const mergeConfirm = useConfirmArm(3500);
  const deleteConfirm = useKeyedConfirmArm(3500);
  const steerConfirm = useKeyedConfirmArm(3500);
  const seededEditIdRef = useRef<string | null>(null);
  const editDraftRef = useRef('');
  editDraftRef.current = editDraft;
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const effectiveThreshold = isTouch ? 1 : COLLAPSE_THRESHOLD;
  const anyBusy = busy || actionBusyKey !== null;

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
      const hadUnsaved = Boolean(seededEditIdRef.current && editDraftRef.current.trim());
      seededEditIdRef.current = null;
      setEditError(null);
      if (hadUnsaved) {
        setTrayNotice('正在编辑的排队指令已被自动下发或移除');
      }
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

  const isCollapsedBar = trayCollapsed && !editingItemId && !hasPausedQueue && !trayError;
  const hiddenCount = !expanded && items.length > effectiveThreshold ? items.length - effectiveThreshold : 0;
  const visibleItems = hiddenCount > 0 ? items.slice(0, effectiveThreshold) : items;

  async function runQueueAction(key: string, fn: () => Promise<void>, fallbackErr: string) {
    if (anyBusy) return;
    setActionBusyKey(key);
    setTrayError(null);
    setTrayNotice(null);
    try {
      await fn();
    } catch (err) {
      setTrayError(formatUiError(err, fallbackErr));
    } finally {
      setActionBusyKey(null);
    }
  }

  async function commitSave(itemId: string) {
    const trimmed = editDraft.trim();
    if (!trimmed) {
      setEditError('指令内容不能为空');
      return;
    }
    setSavingId(itemId);
    setEditError(null);
    try {
      await onSaveEdit(itemId, trimmed);
      seededEditIdRef.current = null;
      onStartEdit(null);
    } catch (err) {
      setEditError(formatUiError(err, '保存失败，请重试'));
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

  const editShortcut = formatShortcutForOs('⌥↑');
  const saveShortcut = formatShortcutForOs('⌘⏎');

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
              : `待发送队列 · ${items.length} 条（当前回合结束后按序下发 · ${editShortcut} 编辑末条）`
          )}
        </span>
        <div className="v3-queue-head-actions">
          {hasPausedQueue && (
            <button
              type="button"
              className="cc-mini-btn v3-queue-resume-btn"
              disabled={anyBusy}
              onClick={() => void runQueueAction('resume', onResume, '恢复队列发送失败')}
            >
              <PlayIcon size={10} /> {actionBusyKey === 'resume' ? '恢复中…' : '继续发送'}
            </button>
          )}
          {items.length >= 2 && (
            <button
              type="button"
              className={`cc-mini-btn ${mergeConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
              disabled={anyBusy}
              title={`将队列中全部 ${items.length} 条指令合并为 1 条（再次点击确认，Esc 取消）`}
              onClick={() =>
                mergeConfirm.trigger(() =>
                  runQueueAction('merge', onMergeAll, '合并队列指令失败'),
                )
              }
            >
              {actionBusyKey === 'merge'
                ? '合并中…'
                : mergeConfirm.armed
                  ? `确认合并 (${items.length})？`
                  : '合并全部'}
            </button>
          )}
          <button
            type="button"
            className={`cc-mini-btn ${clearConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
            disabled={anyBusy}
            title="清空队列中全部待发指令（再次点击确认，Esc 取消）"
            onClick={() =>
              clearConfirm.trigger(() =>
                runQueueAction('clear', onClearAll, '清空排队队列失败'),
              )
            }
          >
            {actionBusyKey === 'clear'
              ? '清空中…'
              : clearConfirm.armed
                ? `确认清空 (${items.length})？`
                : '清空队列'}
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

      {trayError && (
        <div
          className="v3-queue-inline-error"
          role="alert"
          style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '4px 10px' }}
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

      {trayNotice && !trayError && (
        <div
          role="status"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '4px 10px',
            fontSize: 11.5,
            color: 'var(--amber)',
          }}
        >
          <span>{trayNotice}</span>
          <button
            type="button"
            className="cc-mini-btn"
            aria-label="关闭队列提示"
            onClick={() => setTrayNotice(null)}
          >
            <CloseIcon size={10} />
          </button>
        </div>
      )}

      <div ref={listRef} className={`v3-queue-list ${editingItemId ? 'has-editing' : ''}`}>
        {visibleItems.map((item, idx) => {
          const isEditing = editingItemId === item.id;
          const isPreviewExpanded = expandedItemId === item.id;
          const isDeleteArmed = deleteConfirm.armedKey === item.id;
          const isSteerArmed = steerConfirm.armedKey === item.id;
          const chipTooltip =
            Array.isArray(item.chips) && item.chips.length > 0
              ? item.chips.map((c) => c.label || c.value).join(' · ')
              : undefined;
          return (
            <div key={item.id} className={`v3-queue-row ${isEditing ? 'is-editing' : ''} ${isPreviewExpanded ? 'is-preview-expanded' : ''}`}>
              <span className="v3-queue-idx mono">#{idx + 1}</span>
              {isEditing ? (
                <div className="v3-queue-inline-editor">
                  <textarea
                    ref={editTextareaRef}
                    className="v3-queue-inline-textarea"
                    aria-label={`编辑第 ${idx + 1} 条排队指令`}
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
                      aria-label="保存排队指令修改"
                      disabled={savingId === item.id || !editDraft.trim()}
                      onClick={() => void commitSave(item.id)}
                    >
                      {savingId === item.id ? '保存中…' : isTouch ? '保存' : `保存 (${saveShortcut})`}
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label="取消编辑排队指令"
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
                    role="button"
                    tabIndex={0}
                    aria-expanded={isPreviewExpanded}
                    onClick={() => {
                      setExpandedItemId((cur) => (cur === item.id ? null : item.id));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setExpandedItemId((cur) => (cur === item.id ? null : item.id));
                      }
                    }}
                  >
                    {item.prompt}
                  </span>
                  {Array.isArray(item.chips) && item.chips.length > 0 && (
                    <span className="v3-queue-chips mono" title={chipTooltip}>
                      +{item.chips.length} 引用
                    </span>
                  )}
                  <div className="v3-queue-actions">
                    {items.length > 1 && (
                      <>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          disabled={anyBusy || idx === 0}
                          title={idx === 0 ? '已在队首' : '上移队列顺序'}
                          aria-label={`上移第 ${idx + 1} 条`}
                          onClick={() =>
                            void runQueueAction(`up:${item.id}`, () => onReorder(idx, 'up'), '调整队列顺序失败')
                          }
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          disabled={anyBusy || idx === items.length - 1}
                          title={idx === items.length - 1 ? '已在队尾' : '下移队列顺序'}
                          aria-label={`下移第 ${idx + 1} 条`}
                          onClick={() =>
                            void runQueueAction(`down:${item.id}`, () => onReorder(idx, 'down'), '调整队列顺序失败')
                          }
                        >
                          ↓
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={anyBusy}
                      title={`行内编辑（不覆盖主输入框草稿，快捷键 ${editShortcut}）`}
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
                      className={`cc-mini-btn v3-steer-mini-btn ${isSteerArmed ? 'v3-inline-confirm-danger' : ''}`}
                      disabled={anyBusy}
                      title={
                        isSteerArmed
                          ? '再次点击将立即中断当前回合并插队发送'
                          : '立即插队作为 Steer 纠偏指令发送'
                      }
                      onClick={() => {
                        const runSteer = () =>
                          runQueueAction(`promote:${item.id}`, () => onPromote(item.id), '插队发送失败');
                        if (isTouch) {
                          steerConfirm.trigger(item.id, runSteer);
                        } else {
                          void runSteer();
                        }
                      }}
                    >
                      <ZapIcon size={11} />{' '}
                      {actionBusyKey === `promote:${item.id}`
                        ? '插队中…'
                        : isSteerArmed
                          ? '确认插队？'
                          : '插队 Steer'}
                    </button>
                    <button
                      type="button"
                      className={`cc-mini-btn ${isDeleteArmed ? 'v3-inline-confirm-danger' : ''}`}
                      disabled={anyBusy}
                      title={isDeleteArmed ? '再次点击确认移除（Esc 取消）' : '移除该排队指令'}
                      aria-label={isDeleteArmed ? `确认移除第 ${idx + 1} 条` : `移除第 ${idx + 1} 条`}
                      onClick={() =>
                        deleteConfirm.trigger(item.id, () =>
                          runQueueAction(`del:${item.id}`, () => onDelete(item.id), '移除排队指令失败'),
                        )
                      }
                    >
                      {actionBusyKey === `del:${item.id}`
                        ? '…'
                        : isDeleteArmed
                          ? '确认删？'
                          : <CloseIcon size={11} />}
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
