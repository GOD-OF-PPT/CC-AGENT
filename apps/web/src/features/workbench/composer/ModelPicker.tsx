import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronDownIcon, CloseIcon, RefreshIcon } from '../../../components/ui/icons';
import type { HostItem, QuotaStateItem, StoredHarnessCatalogItem } from '../../../lib/api';
import { formatModelOptionLabel, resolveHarnessModels } from '../../../lib/modelCatalog';
import { selectHostQuotasByHarness, type ResolvedQuotaDisplay } from '../../../lib/quotaDisplay';

export interface ParallelModelChoice {
  harness: HarnessKind;
  model: string;
  effort: string;
}

const HARNESS_ORDER: HarnessKind[] = ['codex', 'claude', 'droid', 'antigravity'];

const HARNESS_SHORT: Record<HarnessKind, string> = {
  codex: 'Codex',
  claude: 'Claude',
  droid: 'Droid',
  antigravity: 'Antigravity',
  pty: 'Terminal',
};

export interface ModelPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  composerMode: 'task' | 'external' | 'new';
  activeHost: HostItem | null;
  modelCatalogs: StoredHarnessCatalogItem[];
  quotas?: QuotaStateItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  effectiveHarness: HarnessKind;
  effectiveModel: string;
  effectiveEffort: string;
  pendingCrossHarness: boolean;
  parallelChoices: ParallelModelChoice[];
  onChangeParallelChoices: (next: ParallelModelChoice[]) => void;
  onSelectModel: (harness: HarnessKind, model: string, defaultEffort: string) => void;
}

export function ModelPicker({
  open,
  onOpenChange,
  composerMode,
  activeHost,
  modelCatalogs,
  quotas = [],
  modelsRefreshing = false,
  onRefreshModels,
  effectiveHarness,
  effectiveModel,
  effectiveEffort,
  pendingCrossHarness,
  parallelChoices,
  onChangeParallelChoices,
  onSelectModel,
}: ModelPickerProps) {
  const [browsedHarness, setBrowsedHarness] = useState<HarnessKind>(effectiveHarness);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [isMobileSheet, setIsMobileSheet] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 860 : false,
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncViewport = () => setIsMobileSheet(window.innerWidth <= 860);
    syncViewport();
    window.addEventListener('resize', syncViewport);
    return () => window.removeEventListener('resize', syncViewport);
  }, []);

  // Keep browsed harness synced whenever popover opens; avoid forcing virtual keyboard on touch devices
  useEffect(() => {
    if (!open) return;
    setBrowsedHarness(effectiveHarness);
    setQuery('');
    setHighlightIdx(0);

    const isFinePointer =
      typeof window !== 'undefined' &&
      (typeof window.matchMedia === 'function'
        ? window.matchMedia('(hover: hover) and (pointer: fine)').matches
        : window.innerWidth > 860);

    if (isFinePointer && !isMobileSheet) {
      const timer = window.setTimeout(() => {
        searchInputRef.current?.focus();
      }, 0);
      return () => window.clearTimeout(timer);
    }

    // Dismiss any active mobile keyboard (e.g. composer textarea) so the bottom sheet gets full viewport space
    const activeEl = document.activeElement as HTMLElement | null;
    if (
      activeEl &&
      (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') &&
      activeEl !== searchInputRef.current
    ) {
      activeEl.blur();
    }
    return undefined;
  }, [open, effectiveHarness, isMobileSheet]);

  // Lock background timeline touch gestures while mobile model bottom sheet is open
  useEffect(() => {
    if (!open || !isMobileSheet || typeof document === 'undefined') return;
    document.body.classList.add('v3-model-sheet-open');
    return () => {
      document.body.classList.remove('v3-model-sheet-open');
    };
  }, [open, isMobileSheet]);

  // Close on click/tap outside or Escape
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (wrapRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      onOpenChange(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onOpenChange(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, onOpenChange]);

  // Bulletproof iOS Safari touch-scroll isolation: keep scroll inside model list / harness rail,
  // and block overscroll or non-scrollable drags from bleeding into the background history timeline.
  useEffect(() => {
    if (!open) return;
    const popoverEl = popoverRef.current;
    const backdropEl = backdropRef.current;
    if (!popoverEl) return;

    let lastX = 0;
    let lastY = 0;

    const onTouchStart = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!t) return;
      lastX = t.clientX;
      lastY = t.clientY;
    };

    const onPopoverTouchMove = (e: TouchEvent) => {
      e.stopPropagation();
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - lastX;
      const dy = t.clientY - lastY;
      lastX = t.clientX;
      lastY = t.clientY;

      const target = e.target as Node | null;
      const rail = railRef.current;
      const list = listRef.current;

      if (rail && target && rail.contains(target)) {
        const canScrollX = rail.scrollWidth > rail.clientWidth + 1;
        if (canScrollX && Math.abs(dx) >= Math.abs(dy)) {
          return;
        }
        e.preventDefault();
        return;
      }

      if (list && target && list.contains(target)) {
        const maxScroll = list.scrollHeight - list.clientHeight;
        if (maxScroll <= 1) {
          e.preventDefault();
          return;
        }
        const atTop = list.scrollTop <= 0 && dy > 0;
        const atBottom = list.scrollTop >= maxScroll - 1 && dy < 0;
        if (atTop || atBottom) {
          e.preventDefault();
        }
        return;
      }

      e.preventDefault();
    };

    const onBackdropTouchMove = (e: TouchEvent) => {
      e.preventDefault();
      e.stopPropagation();
    };

    popoverEl.addEventListener('touchstart', onTouchStart, { passive: true });
    popoverEl.addEventListener('touchmove', onPopoverTouchMove, { passive: false });
    backdropEl?.addEventListener('touchmove', onBackdropTouchMove, { passive: false });
    return () => {
      popoverEl.removeEventListener('touchstart', onTouchStart);
      popoverEl.removeEventListener('touchmove', onPopoverTouchMove);
      backdropEl?.removeEventListener('touchmove', onBackdropTouchMove);
    };
  }, [open, isMobileSheet]);

  const availableHarnesses: HarnessKind[] =
    composerMode === 'external' ? [effectiveHarness] : HARNESS_ORDER;

  const browsedCatalog = useMemo(
    () =>
      resolveHarnessModels(
        modelCatalogs,
        activeHost?.id,
        browsedHarness,
        browsedHarness === effectiveHarness ? effectiveModel : undefined,
      ),
    [modelCatalogs, activeHost?.id, browsedHarness, effectiveHarness, effectiveModel],
  );

  const filteredModels = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return browsedCatalog.models;
    return browsedCatalog.models.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.displayName && m.displayName.toLowerCase().includes(q)),
    );
  }, [browsedCatalog.models, query]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [browsedHarness, query]);

  function resolveEffortFor(modelId: string): string {
    const efforts = browsedCatalog.effortsForModel(modelId);
    const meta = browsedCatalog.models.find((x) => x.id === modelId);
    if (browsedHarness === effectiveHarness && efforts.includes(effectiveEffort)) {
      return effectiveEffort;
    }
    return meta?.defaultEffort || efforts[0] || browsedCatalog.defaultEffort;
  }

  function handlePickRow(modelId: string, shiftKey: boolean) {
    const effort = resolveEffortFor(modelId);

    // Shift+Click multi-select in `new` mode
    if (composerMode === 'new' && shiftKey) {
      const baseList: ParallelModelChoice[] =
        parallelChoices.length > 0
          ? parallelChoices
          : [{ harness: effectiveHarness, model: effectiveModel, effort: effectiveEffort }];

      const existsIdx = baseList.findIndex(
        (c) => c.harness === browsedHarness && c.model === modelId,
      );
      let next: ParallelModelChoice[];
      if (existsIdx >= 0) {
        next = baseList.filter((_, i) => i !== existsIdx);
      } else {
        next = [...baseList, { harness: browsedHarness, model: modelId, effort }].slice(0, 6);
      }
      if (next.length <= 1) {
        onChangeParallelChoices([]);
        if (next.length === 1) {
          onSelectModel(next[0]!.harness, next[0]!.model, next[0]!.effort);
        }
      } else {
        onChangeParallelChoices(next);
      }
      return;
    }

    // Standard single selection
    if (parallelChoices.length > 0) {
      onChangeParallelChoices([]);
    }
    onSelectModel(browsedHarness, modelId, effort);
    onOpenChange(false);
  }

  const quotaByHarness = useMemo(() => {
    const map = new Map<HarnessKind, ResolvedQuotaDisplay>();
    for (const disp of selectHostQuotasByHarness(quotas, activeHost?.id)) {
      map.set(disp.quota.harness, disp);
    }
    return map;
  }, [quotas, activeHost?.id]);

  const getHarnessQuotaMeta = (h: HarnessKind): ResolvedQuotaDisplay | null =>
    quotaByHarness.get(h) ?? null;

  const browsedQuota = getHarnessQuotaMeta(browsedHarness);

  const isMulti = composerMode === 'new' && parallelChoices.length > 1;
  const triggerLabel = isMulti
    ? `并行 ${parallelChoices.length} 个模型`
    : `${HARNESS_SHORT[effectiveHarness] ?? effectiveHarness} · ${effectiveModel || '未安装'}`;

  const popoverContent = open ? (
    <div
      ref={popoverRef}
      className={`v3-model-popover ${isMobileSheet ? 'is-mobile-sheet' : ''}`}
      role="dialog"
      aria-modal={isMobileSheet || undefined}
      aria-label="执行器与模型选择器"
    >
      {isMobileSheet && (
        <div className="v3-model-sheet-head">
          <span className="v3-model-sheet-grabber" aria-hidden="true" />
          <div className="v3-model-sheet-title-row">
            <span className="v3-model-sheet-title">选择执行器与模型</span>
            <button
              type="button"
              className="v3-model-sheet-close"
              aria-label="关闭模型选择器"
              onClick={() => onOpenChange(false)}
            >
              <CloseIcon size={14} />
            </button>
          </div>
        </div>
      )}
      <div className="v3-model-popover-body">
        {/* Left Harness Rail */}
        <div ref={railRef} className="v3-model-rail" role="tablist" aria-label="选择执行器">
          {availableHarnesses.map((h) => {
            const countInMulti = isMulti
              ? parallelChoices.filter((c) => c.harness === h).length
              : 0;
            const isSelectedRail = browsedHarness === h;
            const qMeta = getHarnessQuotaMeta(h);
            const cliInfo = activeHost?.clis?.find((c) => c.kind === h);
            const notInstalled = Boolean(cliInfo && cliInfo.installed === false);
            return (
              <button
                key={h}
                type="button"
                role="tab"
                aria-selected={isSelectedRail}
                className={`v3-model-rail-btn ${isSelectedRail ? 'active' : ''} ${notInstalled ? 'is-missing' : ''}`}
                onClick={() => setBrowsedHarness(h)}
              >
                <span className="v3-model-rail-name">{HARNESS_SHORT[h]}</span>
                <span className="v3-model-rail-tags">
                  {countInMulti > 0 && (
                    <span className="v3-model-rail-badge mono">{countInMulti}</span>
                  )}
                  {notInstalled ? (
                    <span className="v3-model-quota-tag muted">未安装</span>
                  ) : qMeta && (qMeta.exhausted || qMeta.remainingPct !== null) ? (
                    <span
                      className={`v3-model-quota-tag mono ${qMeta.exhausted ? 'danger' : qMeta.warning ? 'warn' : ''}`}
                      title={
                        qMeta.exhausted
                          ? `${qMeta.windowLabel}：已耗尽${qMeta.resetText ? ` · ${qMeta.resetText} 后重置` : ''}`
                          : `${qMeta.windowLabel}：剩余 ${qMeta.remainingPct}%（已用 ${qMeta.usedPct}%）${qMeta.resetText ? ` · ${qMeta.resetText} 后重置` : ''}`
                      }
                    >
                      {qMeta.shortBadgeText}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>

        {/* Right Search + Model List */}
        <div className="v3-model-pane">
          <div className="v3-model-search-bar">
            <input
              ref={searchInputRef}
              type="text"
              className="v3-model-search-input"
              value={query}
              placeholder={`搜索 ${HARNESS_SHORT[browsedHarness]} 模型…`}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setHighlightIdx((i) =>
                    filteredModels.length > 0 ? (i + 1) % filteredModels.length : 0,
                  );
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setHighlightIdx((i) =>
                    filteredModels.length > 0
                      ? (i - 1 + filteredModels.length) % filteredModels.length
                      : 0,
                  );
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  const picked = filteredModels[highlightIdx] ?? filteredModels[0];
                  if (picked) {
                    handlePickRow(picked.id, e.shiftKey);
                  }
                }
              }}
            />
            {onRefreshModels && (
              <button
                type="button"
                className="cc-mini-btn"
                disabled={modelsRefreshing}
                title={`实时刷新 ${HARNESS_SHORT[browsedHarness]} 模型目录`}
                aria-label="刷新实时模型列表"
                onClick={() => void onRefreshModels(activeHost?.id, browsedHarness)}
              >
                <RefreshIcon size={12} className={modelsRefreshing ? 'v3-spin-icon' : ''} />
              </button>
            )}
          </div>

          {browsedQuota && (browsedQuota.exhausted || browsedQuota.remainingPct !== null) && (
            <div
              className={`v3-model-quota-strip mono ${browsedQuota.exhausted ? 'danger' : browsedQuota.warning ? 'warn' : ''}`}
            >
              <span>
                {HARNESS_SHORT[browsedHarness]} {browsedQuota.windowLabel}：
                {browsedQuota.exhausted
                  ? '已耗尽（建议切换其他引擎）'
                  : `剩余 ${browsedQuota.remainingPct}%${browsedQuota.usedPct !== null ? `（已用 ${browsedQuota.usedPct}%）` : ''}`}
              </span>
              {browsedQuota.resetText && <span>{browsedQuota.resetText} 后重置</span>}
            </div>
          )}

          <div ref={listRef} className="v3-model-list" role="listbox" aria-label="模型列表">
            {filteredModels.length === 0 ? (
              <div className="v3-model-empty">
                {browsedCatalog.models.length === 0
                  ? `宿主机未安装 ${HARNESS_SHORT[browsedHarness]} CLI`
                  : '无匹配模型'}
              </div>
            ) : (
              filteredModels.map((m, idx) => {
                const isChecked = isMulti
                  ? parallelChoices.some(
                      (c) => c.harness === browsedHarness && c.model === m.id,
                    )
                  : browsedHarness === effectiveHarness && m.id === effectiveModel;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={isChecked}
                    className={`v3-model-row ${!isMobileSheet && idx === highlightIdx ? 'focused' : ''} ${isChecked ? 'selected' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setHighlightIdx(idx);
                    }}
                    onClick={(e) => handlePickRow(m.id, e.shiftKey)}
                  >
                    <span className="v3-model-row-check mono" aria-hidden="true">
                      {isChecked ? <CheckIcon size={12} /> : null}
                    </span>
                    <span className="v3-model-row-label mono">
                      {formatModelOptionLabel(m)}
                    </span>
                    {m.isDefault && <span className="v3-model-default-tag">默认</span>}
                  </button>
                );
              })
            )}
          </div>

          <div className="v3-model-footer">
            <span className="v3-model-footer-hint">
              {composerMode === 'new'
                ? 'Shift+点击可多选并行创建独立 Worktree 会话'
                : composerMode === 'task'
                  ? '跨引擎选择将通过 Portable Handoff 自动交接'
                  : `来源：${browsedCatalog.source}`}
            </span>
            {isMulti && (
              <button
                type="button"
                className="cc-mini-btn"
                onClick={() => onChangeParallelChoices([])}
              >
                清空多选
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div ref={wrapRef} className="v3-model-picker-wrap">
      <button
        type="button"
        className={`cc-inline-select v3-model-picker-trigger mono ${pendingCrossHarness ? 'v3-select-pending' : ''} ${isMulti ? 'is-multi' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="切换执行器与模型"
        title={
          isMulti
            ? `已多选：${parallelChoices.map((c) => `${HARNESS_SHORT[c.harness]}:${c.model}`).join(', ')}`
            : `切换执行器与模型 (⌘⇧M 或 /model) · 当前 ${HARNESS_SHORT[effectiveHarness]} / ${effectiveModel}`
        }
        onClick={() => onOpenChange(!open)}
      >
        <span className="v3-model-trigger-text">{triggerLabel}</span>
        <span className="v3-model-trigger-caret" aria-hidden="true">
          <ChevronDownIcon size={11} />
        </span>
      </button>

      {open &&
        (isMobileSheet && typeof document !== 'undefined'
          ? createPortal(
              <>
                <div
                  ref={backdropRef}
                  className="v3-model-sheet-backdrop"
                  aria-hidden="true"
                  onClick={() => onOpenChange(false)}
                />
                {popoverContent}
              </>,
              document.body,
            )
          : popoverContent)}
    </div>
  );
}
