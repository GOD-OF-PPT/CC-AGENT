import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon, RefreshIcon } from '../../../components/ui/icons';
import { FieldHint } from '../../../components/ui/primitives';
import { projectsApi, type GitBranchListItem } from '../../../lib/api';
import { formatUiError } from '../../../lib/uiError';

const INVALID_GIT_REF_RE = /[\s~^:?*[\]\\]|\.\.|\/\/|@\{|^[.-]|[./]$|\.lock$/;
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  VISUAL_VIEWPORT_EVENT,
  useBackDismiss,
  useIsMobileTouch,
} from '../../../lib/mobileTouch';

export interface BaseBranchPickerProps {
  projectId: string | null;
  value: string;
  onChange: (branch: string) => void;
}

export function BaseBranchPicker({ projectId, value, onChange }: BaseBranchPickerProps) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState<GitBranchListItem[]>([]);
  const [source, setSource] = useState<'live' | 'fallback' | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [desktopPos, setDesktopPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    maxHeight: number;
  } | null>(null);
  const isMobileSheet = useIsMobileTouch(860);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const loadSeqRef = useRef(0);

  const closePicker = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  useBackDismiss(open && isMobileSheet, () => closePicker(false), 'base-branch-sheet');

  const loadBranches = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    if (!projectId) {
      setBranches([]);
      setSource(null);
      setLoadError(null);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await projectsApi.branches(projectId);
      if (seq !== loadSeqRef.current) return;
      setBranches(Array.isArray(res.branches) ? res.branches : []);
      setSource(res.source ?? 'fallback');
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setBranches([]);
      setSource('fallback');
      setLoadError(formatUiError(err, '读取分支列表失败'));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadBranches();
  }, [loadBranches]);

  const defaultBranch = useMemo(
    () =>
      branches.find((b) => b.isCurrent)?.name ||
      branches.find((b) => !b.isRemote)?.name ||
      branches[0]?.name ||
      'main',
    [branches],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return branches;
    return branches.filter((b) => b.name.toLowerCase().includes(q));
  }, [branches, query]);

  const trimmedQuery = query.trim();
  const invalidCustomBranch = trimmedQuery.length > 0 && INVALID_GIT_REF_RE.test(trimmedQuery);
  const canUseCustomBranch =
    trimmedQuery.length > 0 &&
    !invalidCustomBranch &&
    !branches.some((b) => b.name.toLowerCase() === trimmedQuery.toLowerCase());

  const totalOptions = filtered.length + (canUseCustomBranch ? 1 : 0);

  useEffect(() => {
    if (!open) return;
    setHighlightIdx(0);
  }, [open, query, filtered.length]);

  useEffect(() => {
    if (!open || isMobileSheet || !popoverRef.current) return;
    const activeRow = popoverRef.current.querySelector<HTMLElement>('.v3-model-row.focused');
    activeRow?.scrollIntoView?.({ block: 'nearest' });
  }, [open, isMobileSheet, highlightIdx]);

  // Compute viewport-clamped fixed desktop position so `.cc-center-pane { overflow: hidden }` never clips it
  useLayoutEffect(() => {
    if (!open || isMobileSheet || !triggerRef.current || typeof window === 'undefined') {
      setDesktopPos(null);
      return;
    }
    const update = () => {
      const el = triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
      const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const margin = 10;
      const popW = Math.min(288, vw - margin * 2);
      const left = Math.max(margin, Math.min(rect.left, vw - popW - margin));
      const spaceAbove = Math.max(0, rect.top - (offsetTop + margin) - 6);
      const spaceBelow = Math.max(0, offsetTop + vh - margin - rect.bottom - 6);
      const openBelow = spaceAbove < 200 && spaceBelow > spaceAbove;
      const maxHeight = Math.min(340, Math.max(140, Math.floor(openBelow ? spaceBelow : spaceAbove)));
      if (openBelow) {
        setDesktopPos({ left, top: rect.bottom + 6, maxHeight });
      } else {
        setDesktopPos({ left, bottom: (window.innerHeight || vh) - rect.top + 6, maxHeight });
      }
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, isMobileSheet]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    const focusTimer =
      isFinePointerDevice() && !isMobileSheet
        ? window.setTimeout(() => searchRef.current?.focus(), 0)
        : null;
    if (!isFinePointerDevice() || isMobileSheet) {
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') &&
        activeEl !== searchRef.current
      ) {
        activeEl.blur();
      }
    }
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      closePicker(false);
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePicker(!isMobileSheet);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    const detachPopover = popoverRef.current
      ? attachTouchScrollGuard(popoverRef.current, {
          verticalScrollSelectors: ['.v3-branch-list'],
        })
      : undefined;
    const detachBackdrop = backdropRef.current
      ? attachBackdropTouchLock(backdropRef.current)
      : undefined;
    const releaseSheetLock = isMobileSheet ? acquireModelSheetBodyLock() : undefined;
    return () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
      detachPopover?.();
      detachBackdrop?.();
      releaseSheetLock?.();
    };
  }, [open, isMobileSheet, closePicker]);

  if (!projectId) return null;

  const displayBranch = value || defaultBranch;

  const commitBranch = (branchName: string) => {
    onChange(branchName);
    closePicker(!isMobileSheet);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'ArrowDown') {
      if (totalOptions > 0) {
        e.preventDefault();
        setHighlightIdx((prev) => (prev + 1) % totalOptions);
      }
    } else if (e.key === 'ArrowUp') {
      if (totalOptions > 0) {
        e.preventDefault();
        setHighlightIdx((prev) => (prev - 1 + totalOptions) % totalOptions);
      }
    } else if (e.key === 'Enter') {
      if (totalOptions > 0) {
        e.preventDefault();
        if (highlightIdx < filtered.length) {
          commitBranch(filtered[highlightIdx]!.name);
        } else if (canUseCustomBranch) {
          commitBranch(trimmedQuery);
        }
      }
    }
  };

  const popoverContent = open ? (
    <div
      ref={popoverRef}
      className={`v3-branch-popover ${isMobileSheet ? 'is-mobile-sheet' : 'is-fixed-portal'}`}
      role="dialog"
      aria-modal={isMobileSheet || undefined}
      aria-label="选择基础分支"
      style={
        !isMobileSheet && desktopPos
          ? {
              position: 'fixed',
              left: desktopPos.left,
              right: 'auto',
              ...(desktopPos.top !== undefined ? { top: desktopPos.top, bottom: 'auto' } : {}),
              ...(desktopPos.bottom !== undefined ? { bottom: desktopPos.bottom, top: 'auto' } : {}),
              maxHeight: desktopPos.maxHeight,
            }
          : !isMobileSheet
            ? { position: 'fixed', visibility: 'hidden' }
            : undefined
      }
    >
      {isMobileSheet && (
        <div className="v3-model-sheet-head">
          <span className="v3-model-sheet-grabber" aria-hidden="true" />
          <div className="v3-model-sheet-title-row">
            <span className="v3-model-sheet-title">选择 Worktree 基础分支</span>
            <button
              type="button"
              className="v3-model-sheet-close"
              aria-label="关闭分支选择器"
              onClick={() => closePicker(false)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
      )}
      <div className="v3-model-search-bar">
        <input
          ref={searchRef}
          type="text"
          className="v3-model-search-input"
          value={query}
          placeholder="筛选或输入分支名…"
          aria-label="筛选分支名"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
        />
        {query && (
          <button
            type="button"
            className="cc-mini-btn v3-search-clear-btn"
            aria-label="清空分支筛选"
            title="清空"
            onClick={() => {
              setQuery('');
              searchRef.current?.focus();
            }}
          >
            <CloseIcon size={11} />
          </button>
        )}
        <button
          type="button"
          className="cc-mini-btn"
          disabled={loading}
          aria-label="刷新分支列表"
          title="重新从宿主机读取分支列表"
          onClick={() => void loadBranches()}
        >
          <RefreshIcon size={11} className={loading ? 'v3-spin-icon' : ''} />
        </button>
      </div>

      {invalidCustomBranch && (
        <div style={{ padding: '4px 10px 0' }}>
          <FieldHint tone="error">分支名不能包含空格、.. 或 ~ ^ : ? * [ \ 等非法 Git 字符</FieldHint>
        </div>
      )}

      <div className="v3-branch-list" role="listbox" aria-label="分支列表">
        {loadError && filtered.length === 0 ? (
          <div className="v3-model-empty">
            <div>{loadError}</div>
            <button
              type="button"
              className="cc-mini-btn"
              style={{ marginTop: 6 }}
              onClick={() => void loadBranches()}
            >
              重试读取
            </button>
          </div>
        ) : totalOptions === 0 ? (
          <div className="v3-model-empty">{loading ? '读取分支中…' : '无匹配分支'}</div>
        ) : (
          <>
            {filtered.map((b, idx) => {
              const isSelected = displayBranch === b.name;
              const isFocused = !isMobileSheet && idx === highlightIdx;
              return (
                <button
                  key={b.name}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  title={b.name}
                  className={`v3-model-row ${isSelected ? 'selected' : ''} ${isFocused ? 'focused' : ''}`}
                  onMouseEnter={() => {
                    if (!isMobileSheet) setHighlightIdx(idx);
                  }}
                  onClick={() => commitBranch(b.name)}
                >
                  <span className="v3-model-row-check mono" aria-hidden="true">
                    {isSelected ? '✓' : ' '}
                  </span>
                  <span className="v3-model-row-label mono">{b.name}</span>
                  {b.isCurrent && <span className="v3-model-default-tag">当前</span>}
                  {b.isRemote && <span className="v3-branch-remote-tag">remote</span>}
                </button>
              );
            })}
            {canUseCustomBranch && (
              <button
                type="button"
                role="option"
                aria-selected={displayBranch === trimmedQuery}
                title={trimmedQuery}
                className={`v3-model-row ${!isMobileSheet && highlightIdx === filtered.length ? 'focused' : ''}`}
                onMouseEnter={() => {
                  if (!isMobileSheet) setHighlightIdx(filtered.length);
                }}
                onClick={() => commitBranch(trimmedQuery)}
              >
                <span className="v3-model-row-check mono" aria-hidden="true">
                  +
                </span>
                <span className="v3-model-row-label mono">使用自定义分支「{trimmedQuery}」</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  ) : null;

  const isCustomSelection =
    source === 'live' &&
    Boolean(value) &&
    !branches.some((b) => b.name === value);

  return (
    <div ref={wrapRef} className="v3-branch-picker-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`cc-inline-select v3-branch-trigger mono${loadError ? ' is-warning' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="选择 Worktree 基础分支"
        title={
          loadError
            ? `分支读取失败（已回退为 ${displayBranch}）：${loadError}`
            : `Worktree 基础分支：${displayBranch}（来源：${loading && source === null ? '加载中' : source === 'live' ? '宿主机实时' : '项目默认回退'}）`
        }
        onClick={() => setOpen((v) => !v)}
      >
        <span>⑂ {displayBranch}</span>
        {loading && source === null ? (
          <span className="v3-branch-src-tag">加载中…</span>
        ) : loadError ? (
          <span className="v3-branch-src-tag fallback" style={{ color: 'var(--amber)' }}>
            读取失败
          </span>
        ) : isCustomSelection ? (
          <span className="v3-branch-src-tag">自定义</span>
        ) : source ? (
          <span className={`v3-branch-src-tag ${source}`}>
            {source === 'live' ? '实时' : '回退'}
          </span>
        ) : null}
      </button>

      {open &&
        (typeof document !== 'undefined'
          ? createPortal(
              <>
                {isMobileSheet && (
                  <div
                    ref={backdropRef}
                    className="v3-model-sheet-backdrop is-child-sheet"
                    aria-hidden="true"
                    onClick={() => closePicker(false)}
                  />
                )}
                {popoverContent}
              </>,
              document.body,
            )
          : popoverContent)}
    </div>
  );
}
