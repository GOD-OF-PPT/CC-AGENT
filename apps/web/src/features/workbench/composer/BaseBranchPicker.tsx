import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import { CloseIcon, RefreshIcon } from '../../../components/ui/icons';
import { FieldHint } from '../../../components/ui/primitives';
import { projectsApi, type GitBranchListItem } from '../../../lib/api';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  VISUAL_VIEWPORT_EVENT,
  useBackDismiss,
  useIsMobileTouch,
} from '../../../lib/mobileTouch';
import { formatUiError } from '../../../lib/uiError';
import { isTopmostModalContainer, useModalFocus } from '../../../lib/useModalFocus';

const INVALID_GIT_REF_RE = /[\s~^:?*[\]\\]|\.\.|\/\/|@\{|^[.-]|[./]$|\.lock$/;

export interface BaseBranchPickerProps {
  projectId: string | null;
  value: string;
  onChange: (branch: string) => void;
}

export function BaseBranchPicker({ projectId, value, onChange }: BaseBranchPickerProps) {
  const popoverId = useId();
  const listboxId = useId();
  const invalidHintId = useId();
  const [open, setOpen] = useState(false);
  const [trackedProjectId, setTrackedProjectId] = useState<string | null>(projectId);
  const [branches, setBranches] = useState<GitBranchListItem[]>([]);
  const [source, setSource] = useState<'live' | 'fallback' | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [desktopPos, setDesktopPos] = useState<{
    left: number;
    top: number;
    openBelow: boolean;
    maxHeight: number;
  } | null>(null);
  const isMobileSheet = useIsMobileTouch(860);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const loadSeqRef = useRef(0);
  const lastProjectIdRef = useRef<string | null>(projectId);
  const queryRef = useRef(query);
  queryRef.current = query;
  const backdropSwallowCleanupRef = useRef<(() => void) | null>(null);

  if (trackedProjectId !== projectId) {
    setTrackedProjectId(projectId);
    setBranches([]);
    setSource(null);
    setQuery('');
    setLoadError(null);
    setHighlightIdx(0);
    if (!projectId) {
      setOpen(false);
    }
  }

  const closePicker = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const armBackdropClickSwallow = useCallback((armedBackdrop: Element) => {
    backdropSwallowCleanupRef.current?.();
    let timer: number | null = null;
    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener('click', onClickCapture, true);
      if (backdropSwallowCleanupRef.current === cleanup) {
        backdropSwallowCleanupRef.current = null;
      }
    };
    const onClickCapture = (clickEv: MouseEvent) => {
      cleanup();
      if (clickEv.target === armedBackdrop) {
        clickEv.preventDefault();
        clickEv.stopPropagation();
      }
    };
    document.addEventListener('click', onClickCapture, true);
    timer = window.setTimeout(cleanup, 400);
    backdropSwallowCleanupRef.current = cleanup;
  }, []);

  useEffect(() => {
    return () => {
      backdropSwallowCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    if (!projectId && open) {
      setOpen(false);
    }
  }, [projectId, open]);

  useModalFocus({
    open: open && isMobileSheet,
    containerRef: popoverRef,
    handleEscape: false,
    trapTab: true,
    restoreFocus: true,
    initialFocusSelector: '.v3-model-sheet-close',
  });

  useBackDismiss(open && isMobileSheet, () => closePicker(false), 'base-branch-sheet');

  const loadBranches = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const projectChanged = lastProjectIdRef.current !== projectId;
    lastProjectIdRef.current = projectId;
    if (!projectId) {
      setOpen(false);
      setBranches([]);
      setSource(null);
      setLoadError(null);
      setQuery('');
      setLoading(false);
      return;
    }
    if (projectChanged) {
      setBranches([]);
      setSource(null);
      setQuery('');
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await projectsApi.branches(projectId);
      if (seq !== loadSeqRef.current) return;
      setBranches(Array.isArray(res.branches) ? res.branches : []);
      setSource(res.source ?? 'fallback');
      setLoadError(null);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (projectChanged) {
        setBranches([]);
        setSource('fallback');
      } else {
        setSource((prev) => prev ?? 'fallback');
      }
      setLoadError(formatUiError(err, '读取分支列表失败'));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void loadBranches();
    return () => {
      loadSeqRef.current += 1;
    };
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
  const safeHighlightIdx = totalOptions > 0 ? Math.min(highlightIdx, totalOptions - 1) : -1;
  const activeOptionId =
    !isMobileSheet && safeHighlightIdx >= 0 ? `${listboxId}-opt-${safeHighlightIdx}` : undefined;

  useEffect(() => {
    if (!open) return;
    setHighlightIdx(0);
  }, [open, query, filtered.length]);

  useEffect(() => {
    if (!open || isMobileSheet || !popoverRef.current) return;
    const activeRow = popoverRef.current.querySelector<HTMLElement>('.v3-model-row.focused');
    activeRow?.scrollIntoView?.({ block: 'nearest' });
  }, [open, isMobileSheet, safeHighlightIdx]);

  // Compute viewport-clamped fixed desktop position so `.cc-center-pane { overflow: hidden }` never clips it
  useLayoutEffect(() => {
    if (!open || isMobileSheet || !triggerRef.current || typeof window === 'undefined') {
      setDesktopPos(null);
      return;
    }
    const update = (e?: Event) => {
      if (
        e?.type === 'scroll' &&
        popoverRef.current &&
        e.target instanceof Node &&
        popoverRef.current.contains(e.target)
      ) {
        return;
      }
      const el = triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const vv = window.visualViewport;
      const vw =
        vv && typeof vv.width === 'number' && Number.isFinite(vv.width) && vv.width > 0
          ? Math.round(vv.width)
          : window.innerWidth || 1280;
      const vh =
        vv && typeof vv.height === 'number' && Number.isFinite(vv.height) && vv.height > 0
          ? Math.round(vv.height)
          : window.innerHeight || 800;
      const offsetLeft =
        vv && typeof vv.offsetLeft === 'number' && Number.isFinite(vv.offsetLeft)
          ? Math.round(vv.offsetLeft)
          : 0;
      const offsetTop =
        vv && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop)
          ? Math.round(vv.offsetTop)
          : 0;
      const margin = 10;
      const popW = Math.min(288, Math.max(120, vw - margin * 2));
      const left = Math.max(
        offsetLeft + margin,
        Math.min(offsetLeft + vw - popW - margin, rect.left),
      );
      const spaceAbove = Math.max(0, rect.top - (offsetTop + margin) - 6);
      const spaceBelow = Math.max(0, offsetTop + vh - margin - rect.bottom - 6);
      const openBelow = spaceAbove < 200 && spaceBelow > spaceAbove;
      const maxHeight = Math.min(
        340,
        Math.max(120, Math.min(vh - margin * 2, Math.floor(openBelow ? spaceBelow : spaceAbove))),
      );
      const popRect = popoverRef.current?.getBoundingClientRect();
      const rawH = popRect && popRect.height > 20 ? Math.ceil(popRect.height) : maxHeight;
      const popH = Math.min(maxHeight, rawH);
      const top = openBelow
        ? Math.max(offsetTop + margin, Math.min(offsetTop + vh - margin - popH, rect.bottom + 6))
        : Math.min(offsetTop + vh - margin, Math.max(offsetTop + margin + popH, rect.top - 6));
      setDesktopPos({ left, top, openBelow, maxHeight });
    };
    update();
    const raf = window.requestAnimationFrame(() => update());
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && popoverRef.current) {
      ro = new ResizeObserver(() => update());
      ro.observe(popoverRef.current);
    }
    window.addEventListener('resize', update);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, isMobileSheet, filtered.length, invalidCustomBranch, Boolean(loadError)]);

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
      if (target instanceof Element && target.matches('.v3-modal-backdrop')) {
        armBackdropClickSwallow(target);
      }
      closePicker(false);
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (e.defaultPrevented || hasActiveConfirmArm()) return;
      const anchor = isMobileSheet
        ? popoverRef.current
        : (triggerRef.current ?? popoverRef.current);
      if (!isTopmostModalContainer(anchor)) return;
      e.preventDefault();
      e.stopPropagation();
      if (queryRef.current.length > 0) {
        setQuery('');
        setHighlightIdx(0);
        if (
          (!isMobileSheet && isFinePointerDevice()) ||
          document.activeElement === searchRef.current
        ) {
          searchRef.current?.focus();
        }
        return;
      }
      closePicker(!isMobileSheet);
    };
    if (!isMobileSheet) {
      document.addEventListener('pointerdown', onPointerDown, true);
    }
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
      if (!isMobileSheet) {
        document.removeEventListener('pointerdown', onPointerDown, true);
      }
      window.removeEventListener('keydown', onKeyCapture, true);
      detachPopover?.();
      detachBackdrop?.();
      releaseSheetLock?.();
    };
  }, [open, isMobileSheet, closePicker, armBackdropClickSwallow]);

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
    } else if (e.key === 'Home') {
      if (totalOptions > 0) {
        e.preventDefault();
        setHighlightIdx(0);
      }
    } else if (e.key === 'End') {
      if (totalOptions > 0) {
        e.preventDefault();
        setHighlightIdx(Math.max(0, totalOptions - 1));
      }
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (totalOptions > 0 && safeHighlightIdx >= 0) {
        if (safeHighlightIdx < filtered.length) {
          commitBranch(filtered[safeHighlightIdx]!.name);
        } else if (canUseCustomBranch) {
          commitBranch(trimmedQuery);
        }
      }
    }
  };

  const showInlineErrorBanner = Boolean(loadError && (branches.length > 0 || totalOptions > 0));

  const popoverContent = open ? (
    <div
      ref={popoverRef}
      id={popoverId}
      tabIndex={-1}
      className={`v3-branch-popover ${isMobileSheet ? 'is-mobile-sheet' : 'is-fixed-portal'}`}
      role="dialog"
      aria-modal={isMobileSheet || undefined}
      aria-label="选择基础分支"
      style={
        isMobileSheet
          ? { zIndex: 125 }
          : desktopPos
            ? {
                position: 'fixed',
                left: desktopPos.left,
                right: 'auto',
                top: desktopPos.top,
                bottom: 'auto',
                maxHeight: desktopPos.maxHeight,
                transform: desktopPos.openBelow ? undefined : 'translateY(-100%)',
              }
            : { position: 'fixed', visibility: 'hidden' }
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
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          aria-invalid={invalidCustomBranch || undefined}
          aria-describedby={invalidCustomBranch ? invalidHintId : undefined}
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
        <div id={invalidHintId} className="v3-branch-invalid-hint">
          <FieldHint tone="error">分支名不能包含空格、.. 或 ~ ^ : ? * [ \ 等非法 Git 字符</FieldHint>
        </div>
      )}

      {showInlineErrorBanner && loadError && (
        <div className="v3-branch-error-banner" role="alert">
          <span className="v3-branch-error-text">{loadError}</span>
          <button
            type="button"
            className="cc-mini-btn v3-branch-retry-btn"
            disabled={loading}
            onClick={() => void loadBranches()}
          >
            重试
          </button>
        </div>
      )}

      <div className="v3-branch-list" id={listboxId} role="listbox" aria-label="分支列表">
        {loadError && !showInlineErrorBanner ? (
          <div className="v3-model-empty" role="alert">
            <div>{loadError}</div>
            <button
              type="button"
              className="cc-mini-btn v3-branch-retry-btn"
              disabled={loading}
              onClick={() => void loadBranches()}
            >
              重试读取
            </button>
          </div>
        ) : totalOptions === 0 ? (
          <div className="v3-model-empty">
            <div>{loading ? '读取分支中…' : '无匹配分支'}</div>
            {trimmedQuery.length > 0 ? (
              <button
                type="button"
                className="cc-mini-btn v3-branch-retry-btn"
                onClick={() => {
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                清空筛选
              </button>
            ) : branches.length === 0 && !loading ? (
              <button
                type="button"
                className="cc-mini-btn v3-branch-retry-btn"
                onClick={() => void loadBranches()}
              >
                刷新重试
              </button>
            ) : null}
          </div>
        ) : (
          <>
            {filtered.map((b, idx) => {
              const isSelected = displayBranch === b.name;
              const isFocused = !isMobileSheet && idx === safeHighlightIdx;
              return (
                <button
                  key={b.name}
                  id={`${listboxId}-opt-${idx}`}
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
                id={`${listboxId}-opt-${filtered.length}`}
                type="button"
                role="option"
                aria-selected={displayBranch === trimmedQuery}
                title={trimmedQuery}
                className={`v3-model-row ${!isMobileSheet && safeHighlightIdx === filtered.length ? 'focused' : ''}`}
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
        aria-controls={open ? popoverId : undefined}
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
          <span className="v3-branch-src-tag is-error">读取失败</span>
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
                    onClick={(e) => {
                      e.stopPropagation();
                      closePicker(false);
                    }}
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
