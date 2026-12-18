import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronDownIcon, CloseIcon, RefreshIcon, SignalBarsIcon } from '../../../components/ui/icons';
import { getEffortSignalLevel, HarnessBadge as V5HarnessBadge } from '../../../components/ui/IconFirst';
import type {
  HostItem,
  ModelChannelItem,
  QuotaStateItem,
  StoredHarnessCatalogItem,
} from '../../../lib/api';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../../lib/mobileTouch';
import {
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../../lib/modelCatalog';
import {
  extractFactoryDualPools,
  formatQuotaCountdown,
  selectAntigravityPoolQuotas,
  selectChannelQuotaDisplay,
  selectHostQuotasByHarness,
  selectModelAwareHarnessQuota,
  type ResolvedQuotaDisplay,
} from '../../../lib/quotaDisplay';

export interface ParallelModelChoice {
  harness: HarnessKind;
  channelId?: string | null;
  model: string;
  effort: string;
}

type BrowsedTarget =
  | { kind: 'builtin'; harness: HarnessKind }
  | { kind: 'channel'; channelId: string };

const HARNESS_ORDER: HarnessKind[] = ['codex', 'claude', 'droid', 'antigravity', 'dsh'];
const CHANNEL_CARRIER_HARNESSES: Array<'codex' | 'claude' | 'droid' | 'dsh'> = ['codex', 'claude', 'droid', 'dsh'];
const EMPTY_MODEL_CHANNELS: ModelChannelItem[] = [];
const EMPTY_QUOTAS: QuotaStateItem[] = [];

const HARNESS_SHORT: Record<HarnessKind, string> = {
  codex: 'Codex',
  claude: 'Claude',
  droid: 'Droid',
  antigravity: 'Antigravity',
  dsh: 'DSH',
  pty: 'Terminal',
};

const EFFORT_SHORT_LABELS: Record<string, string> = {
  off: 'Off',
  none: 'Off',
  minimal: 'Min',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
  ultra: 'Ultra',
};

export interface ModelPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  composerMode: 'task' | 'external' | 'new';
  activeHost: HostItem | null;
  modelCatalogs: StoredHarnessCatalogItem[];
  modelChannels?: ModelChannelItem[];
  quotas?: QuotaStateItem[];
  modelsRefreshing?: boolean;
  onRefreshModels?: (hostId?: string | null, harness?: HarnessKind) => Promise<void>;
  onProbeChannelModels?: (channelId: string) => Promise<void>;
  onOpenChannelSettings?: () => void;
  effectiveHarness: HarnessKind;
  effectiveChannelId?: string | null;
  effectiveModel: string;
  effectiveEffort: string;
  pendingCrossHarness: boolean;
  parallelChoices: ParallelModelChoice[];
  onChangeParallelChoices: (next: ParallelModelChoice[]) => void;
  onSelectModel: (
    harness: HarnessKind,
    model: string,
    defaultEffort: string,
    channelId?: string | null,
  ) => void;
  onChangeEffort?: (nextEffort: string) => void;
}

export function ModelPicker({
  open,
  onOpenChange,
  composerMode,
  activeHost,
  modelCatalogs,
  modelChannels = EMPTY_MODEL_CHANNELS,
  quotas = EMPTY_QUOTAS,
  modelsRefreshing = false,
  onRefreshModels,
  onProbeChannelModels,
  onOpenChannelSettings,
  effectiveHarness,
  effectiveChannelId = null,
  effectiveModel,
  effectiveEffort,
  pendingCrossHarness,
  parallelChoices,
  onChangeParallelChoices,
  onSelectModel,
  onChangeEffort,
}: ModelPickerProps) {
  const [browsedTarget, setBrowsedTarget] = useState<BrowsedTarget>(() =>
    effectiveChannelId
      ? { kind: 'channel', channelId: effectiveChannelId }
      : { kind: 'builtin', harness: effectiveHarness },
  );
  const [channelCarrierOverrides, setChannelCarrierOverrides] = useState<
    Record<string, 'codex' | 'claude' | 'droid' | 'dsh'>
  >({});
  const [channelProbing, setChannelProbing] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [draftEffort, setDraftEffort] = useState(effectiveEffort);
  const [touchMultiMode, setTouchMultiMode] = useState(false);
  const isMobileSheet = useIsMobileTouch(860);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useBackDismiss(open && isMobileSheet, () => onOpenChange(false), 'model-picker-sheet');

  const enabledChannels = useMemo(
    () => modelChannels.filter((c) => c.enabled),
    [modelChannels],
  );

  const hasEffectiveChannel = useMemo(
    () => Boolean(effectiveChannelId && modelChannels.some((c) => c.id === effectiveChannelId)),
    [effectiveChannelId, modelChannels],
  );

  // Keep browsed target synced whenever popover opens; avoid forcing virtual keyboard on touch devices
  useEffect(() => {
    if (!open) return;
    setBrowsedTarget((prev) => {
      if (effectiveChannelId && hasEffectiveChannel) {
        return prev.kind === 'channel' && prev.channelId === effectiveChannelId
          ? prev
          : { kind: 'channel', channelId: effectiveChannelId };
      }
      return prev.kind === 'builtin' && prev.harness === effectiveHarness
        ? prev
        : { kind: 'builtin', harness: effectiveHarness };
    });
    if (
      effectiveChannelId &&
      hasEffectiveChannel &&
      (effectiveHarness === 'codex' || effectiveHarness === 'claude' || effectiveHarness === 'droid' || effectiveHarness === 'dsh')
    ) {
      setChannelCarrierOverrides((prev) =>
        prev[effectiveChannelId] === effectiveHarness
          ? prev
          : { ...prev, [effectiveChannelId]: effectiveHarness },
      );
    }
    setQuery('');
    setHighlightIdx(0);
    setDraftEffort(effectiveEffort);

    if (isFinePointerDevice() && !isMobileSheet) {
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
  }, [open, effectiveHarness, effectiveChannelId, hasEffectiveChannel, isMobileSheet]);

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

    const detachPopover = attachTouchScrollGuard(popoverEl, {
      verticalScrollSelectors: ['.v3-model-list'],
      horizontalScrollSelectors: ['.v3-model-rail', '.v3-model-effort-pills'],
    });
    const detachBackdrop = backdropEl ? attachBackdropTouchLock(backdropEl) : undefined;
    return () => {
      detachPopover();
      detachBackdrop?.();
    };
  }, [open, isMobileSheet]);

  const availableHarnesses: HarnessKind[] = HARNESS_ORDER;

  const browsedChannel = useMemo(
    () =>
      browsedTarget.kind === 'channel'
        ? modelChannels.find((c) => c.id === browsedTarget.channelId) ?? null
        : null,
    [browsedTarget, modelChannels],
  );
  const browsedChannelId: string | null = browsedChannel ? browsedChannel.id : null;
  const browsedIsFactorySub = browsedChannel?.wireProtocol === 'factory_subscription';
  const browsedHarness: HarnessKind = browsedChannel
    ? browsedIsFactorySub
      ? 'droid'
      : (channelCarrierOverrides[browsedChannel.id] ?? browsedChannel.carrierHarness)
    : browsedTarget.kind === 'builtin'
      ? browsedTarget.harness
      : effectiveHarness;
  const browsedLabel = browsedChannel
    ? browsedChannel.name
    : (HARNESS_SHORT[browsedHarness] ?? browsedHarness);

  const browsedCatalog = useMemo(() => {
    const isCurrentContext =
      (effectiveChannelId ?? null) === browsedChannelId && browsedHarness === effectiveHarness;
    if (browsedChannel) {
      return resolveChannelModels(
        browsedChannel,
        isCurrentContext ? effectiveModel : undefined,
      );
    }
    return resolveHarnessModels(
      modelCatalogs,
      activeHost?.id,
      browsedHarness,
      isCurrentContext ? effectiveModel : undefined,
    );
  }, [
    browsedChannel,
    browsedChannelId,
    modelCatalogs,
    activeHost?.id,
    browsedHarness,
    effectiveHarness,
    effectiveChannelId,
    effectiveModel,
  ]);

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
    setDraftEffort(effectiveEffort);
  }, [effectiveEffort]);

  useEffect(() => {
    const isCurrentCtx =
      (effectiveChannelId ?? null) === browsedChannelId && browsedHarness === effectiveHarness;
    if (isCurrentCtx && effectiveModel) {
      const idx = filteredModels.findIndex((m) => m.id === effectiveModel);
      if (idx >= 0) {
        setHighlightIdx(idx);
        return;
      }
    }
    setHighlightIdx(0);
  }, [browsedHarness, browsedChannelId, query, effectiveChannelId, effectiveHarness, effectiveModel, filteredModels.length]);

  const isBrowsingCurrentCtx =
    (effectiveChannelId ?? null) === browsedChannelId && browsedHarness === effectiveHarness;

  const effortTargetModel = useMemo(() => {
    if (isBrowsingCurrentCtx && effectiveModel) {
      const activeMatch = browsedCatalog.models.find((m) => m.id === effectiveModel);
      if (activeMatch) return activeMatch;
    }
    if (filteredModels.length === 0) return null;
    return filteredModels[highlightIdx] ?? filteredModels[0] ?? null;
  }, [isBrowsingCurrentCtx, effectiveModel, browsedCatalog.models, filteredModels, highlightIdx]);

  const effortOptions = useMemo(() => {
    if (!effortTargetModel) return [];
    const list = browsedCatalog.effortsForModel(effortTargetModel.id);
    return list.filter((e) => e && e.trim().length > 0);
  }, [browsedCatalog, effortTargetModel]);

  const activeDraftEffort = useMemo(() => {
    if (effortOptions.length === 0) return '';
    if (draftEffort && effortOptions.includes(draftEffort)) {
      return draftEffort;
    }
    if (isBrowsingCurrentCtx && effectiveEffort && effortOptions.includes(effectiveEffort)) {
      return effectiveEffort;
    }
    if (effortTargetModel?.defaultEffort && effortOptions.includes(effortTargetModel.defaultEffort)) {
      return effortTargetModel.defaultEffort;
    }
    return effortOptions[effortOptions.length - 1] ?? '';
  }, [
    effortOptions,
    draftEffort,
    isBrowsingCurrentCtx,
    effectiveEffort,
    effortTargetModel,
  ]);

  function handlePickEffort(nextEff: string) {
    setDraftEffort(nextEff);
    if (isBrowsingCurrentCtx) {
      onChangeEffort?.(nextEff);
    }
  }

  function resolveEffortFor(modelId: string): string {
    const efforts = browsedCatalog.effortsForModel(modelId);
    const meta = browsedCatalog.models.find((x) => x.id === modelId);
    if (draftEffort && efforts.includes(draftEffort)) {
      return draftEffort;
    }
    if (
      (effectiveChannelId ?? null) === browsedChannelId &&
      browsedHarness === effectiveHarness &&
      efforts.includes(effectiveEffort)
    ) {
      return effectiveEffort;
    }
    return meta?.defaultEffort || browsedCatalog.defaultEffort || efforts[0];
  }

  function emitSelect(harness: HarnessKind, modelId: string, effort: string, channelId?: string | null) {
    if (channelId) {
      onSelectModel(harness, modelId, effort, channelId);
    } else {
      onSelectModel(harness, modelId, effort);
    }
  }

  function handlePickRow(modelId: string, shiftKey: boolean) {
    const effort = resolveEffortFor(modelId);

    // Shift+Click multi-select in `new` mode
    if (composerMode === 'new' && shiftKey) {
      const baseList: ParallelModelChoice[] =
        parallelChoices.length > 0
          ? parallelChoices
          : [
              {
                harness: effectiveHarness,
                ...(effectiveChannelId ? { channelId: effectiveChannelId } : {}),
                model: effectiveModel,
                effort: effectiveEffort,
              },
            ];

      const existsIdx = baseList.findIndex(
        (c) =>
          (c.channelId ?? null) === browsedChannelId &&
          c.harness === browsedHarness &&
          c.model === modelId,
      );
      let next: ParallelModelChoice[];
      if (existsIdx >= 0) {
        next = baseList.filter((_, i) => i !== existsIdx);
      } else {
        next = [
          ...baseList,
          {
            harness: browsedHarness,
            ...(browsedChannelId ? { channelId: browsedChannelId } : {}),
            model: modelId,
            effort,
          },
        ].slice(0, 6);
      }
      if (next.length <= 1) {
        onChangeParallelChoices([]);
        if (next.length === 1) {
          emitSelect(next[0]!.harness, next[0]!.model, next[0]!.effort, next[0]!.channelId);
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
    emitSelect(browsedHarness, modelId, effort, browsedChannelId);
    onOpenChange(false);
  }

  const quotaByHarness = useMemo(() => {
    const map = new Map<HarnessKind, ResolvedQuotaDisplay>();
    for (const disp of selectHostQuotasByHarness(quotas, activeHost?.id)) {
      map.set(disp.quota.harness, disp);
    }
    return map;
  }, [quotas, activeHost?.id]);

  const agyPools = useMemo(
    () => selectAntigravityPoolQuotas(quotas, activeHost?.id),
    [quotas, activeHost?.id],
  );

  const getHarnessQuotaMeta = (h: HarnessKind): ResolvedQuotaDisplay | null => {
    if (h === 'antigravity' && !effectiveChannelId && effectiveHarness === 'antigravity') {
      return (
        selectModelAwareHarnessQuota(quotas, 'antigravity', effectiveModel, activeHost?.id) ??
        quotaByHarness.get('antigravity') ??
        null
      );
    }
    return quotaByHarness.get(h) ?? null;
  };

  const browsedQuota = browsedChannel
    ? selectChannelQuotaDisplay(quotas, browsedChannel.id, activeHost?.id)
    : getHarnessQuotaMeta(browsedHarness);
  const browsedFactoryPools = browsedIsFactorySub
    ? extractFactoryDualPools(browsedQuota?.quota ?? null, browsedChannel)
    : null;

  const activeChannel = useMemo(
    () => (effectiveChannelId ? modelChannels.find((c) => c.id === effectiveChannelId) ?? null : null),
    [effectiveChannelId, modelChannels],
  );

  const isMulti = composerMode === 'new' && parallelChoices.length > 1;
  const triggerLabel = isMulti
    ? `并行 ${parallelChoices.length} 个模型`
    : activeChannel
      ? `${activeChannel.name}${effectiveHarness !== activeChannel.carrierHarness ? ` (${HARNESS_SHORT[effectiveHarness]})` : ''} · ${effectiveModel || '未配置'}`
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
        {/* Left Harness & Custom Channel Rail */}
        <div ref={railRef} className="v3-model-rail" role="tablist" aria-label="选择执行器或模型渠道">
          {availableHarnesses.map((h) => {
            const countInMulti = isMulti
              ? parallelChoices.filter((c) => !c.channelId && c.harness === h).length
              : 0;
            const isSelectedRail = browsedTarget.kind === 'builtin' && browsedTarget.harness === h;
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
                onClick={() => setBrowsedTarget({ kind: 'builtin', harness: h })}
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

          {enabledChannels.length > 0 && (
            <>
              <div className="v3-model-rail-divider" aria-hidden="true">
                自定义渠道
              </div>
              {enabledChannels.map((ch) => {
                const countInMulti = isMulti
                  ? parallelChoices.filter((c) => c.channelId === ch.id).length
                  : 0;
                const isSelectedRail =
                  browsedTarget.kind === 'channel' && browsedTarget.channelId === ch.id;
                const chQuota = selectChannelQuotaDisplay(quotas, ch.id, activeHost?.id);
                const chFactoryPools =
                  ch.wireProtocol === 'factory_subscription'
                    ? extractFactoryDualPools(chQuota?.quota ?? null, ch)
                    : null;
                const budgetPct = ch.usageSummary?.budgetUsedPercent ?? null;
                const isExhausted = chFactoryPools
                  ? chFactoryPools.standard.exhausted && chFactoryPools.core.exhausted
                  : Boolean(chQuota?.exhausted) || ch.usageSummary?.status === 'exhausted';
                const isWarn =
                  !isExhausted &&
                  (chFactoryPools
                    ? chFactoryPools.standard.exhausted ||
                      chFactoryPools.standard.warning ||
                      chFactoryPools.core.warning
                    : Boolean(chQuota?.warning) || ch.usageSummary?.status === 'warning');
                const cliInfo = activeHost?.clis?.find((c) => c.kind === ch.carrierHarness);
                const notInstalled = Boolean(cliInfo && cliInfo.installed === false);

                return (
                  <button
                    key={`ch:${ch.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isSelectedRail}
                    title={
                      chFactoryPools
                        ? `${ch.name} · Standard 剩余 ${chFactoryPools.standard.effectiveRemainingPct}% · Droid Core 剩余 ${chFactoryPools.core.effectiveRemainingPct}%`
                        : `${ch.name} · 承载 CLI: ${HARNESS_SHORT[ch.carrierHarness]} · ${ch.baseUrl}`
                    }
                    className={`v3-model-rail-btn ${isSelectedRail ? 'active' : ''} ${notInstalled ? 'is-missing' : ''}`}
                    onClick={() => setBrowsedTarget({ kind: 'channel', channelId: ch.id })}
                  >
                    <span className="v3-model-rail-name">{ch.name}</span>
                    <span className="v3-model-rail-tags">
                      {countInMulti > 0 && (
                        <span className="v3-model-rail-badge mono">{countInMulti}</span>
                      )}
                      {isExhausted ? (
                        <span className="v3-model-quota-tag mono danger">已耗尽</span>
                      ) : chFactoryPools ? (
                        chFactoryPools.standard.exhausted ? (
                          <span className="v3-model-quota-tag mono warn">
                            Core {chFactoryPools.core.effectiveRemainingPct}%
                          </span>
                        ) : (
                          <span className={`v3-model-quota-tag mono ${isWarn ? 'warn' : ''}`}>
                            剩余 {chFactoryPools.standard.effectiveRemainingPct}%
                          </span>
                        )
                      ) : budgetPct !== null ? (
                        <span className={`v3-model-quota-tag mono ${isWarn ? 'warn' : ''}`}>
                          {Math.max(0, Math.round(100 - budgetPct))}%
                        </span>
                      ) : (
                        <span className="v3-model-rail-carrier-tag mono">
                          {HARNESS_SHORT[ch.carrierHarness]}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}
            </>
          )}

          {onOpenChannelSettings && (
            <button
              type="button"
              className="v3-model-rail-add-btn"
              title="打开设置添加或管理自定义模型渠道"
              onClick={() => {
                onOpenChange(false);
                onOpenChannelSettings();
              }}
            >
              + 渠道设置
            </button>
          )}
        </div>

        {/* Right Search + Model List */}
        <div className="v3-model-pane">
          <div className="v3-model-search-bar">
            <input
              ref={searchInputRef}
              type="text"
              className="v3-model-search-input"
              value={query}
              placeholder={`搜索 ${browsedLabel} 模型…`}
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
            {browsedChannel && browsedIsFactorySub ? (
            <div
              className={`v3-model-quota-strip mono ${
                browsedFactoryPools?.standard.exhausted && browsedFactoryPools?.core.exhausted
                  ? 'danger'
                  : browsedFactoryPools?.standard.exhausted ||
                      browsedFactoryPools?.standard.warning ||
                      browsedFactoryPools?.core.warning
                    ? 'warn'
                    : ''
              }`}
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 3 }}
            >
              {browsedFactoryPools ? (
                <>
                  {(
                    [
                      {
                        label: 'Standard（Claude/GPT）',
                        pool: browsedFactoryPools.standard,
                      },
                      {
                        label: 'Droid Core（DeepSeek/Qwen）',
                        pool: browsedFactoryPools.core,
                      },
                    ] as const
                  ).map(({ label, pool }) => {
                    const details: string[] = [];
                    if (pool.fiveHourUsedPct !== null) {
                      details.push(`5h 余 ${Math.max(0, Math.round(100 - pool.fiveHourUsedPct))}%`);
                    }
                    if (pool.weeklyUsedPct !== null) {
                      details.push(`周余 ${Math.max(0, Math.round(100 - pool.weeklyUsedPct))}%`);
                    }
                    if (pool.monthlyUsedPct !== null) {
                      details.push(`月余 ${Math.max(0, Math.round(100 - pool.monthlyUsedPct))}%`);
                    }
                    const resetCd = formatQuotaCountdown(pool.primaryResetAt);
                    return (
                      <div
                        key={label}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <span>
                          {label}：
                          {pool.exhausted
                            ? '已耗尽'
                            : `剩余 ${pool.effectiveRemainingPct}%${details.length > 0 ? `（${details.join(' · ')}）` : ''}`}
                        </span>
                        {resetCd && resetCd !== '即将重置' && <span>{resetCd} 后重置</span>}
                      </div>
                    );
                  })}
                </>
              ) : (
                <span>Droid 官方订阅账号 · 点击右侧刷新同步 Standard / Droid Core 双池配额</span>
              )}
            </div>
          ) : browsedChannel ? (
              onProbeChannelModels && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  disabled={channelProbing}
                  title={`探测并刷新 ${browsedChannel.name} 的 /models 列表`}
                  aria-label="探测自定义渠道模型列表"
                  onClick={async () => {
                    setChannelProbing(true);
                    try {
                      await onProbeChannelModels(browsedChannel.id);
                    } finally {
                      setChannelProbing(false);
                    }
                  }}
                >
                  <RefreshIcon size={12} className={channelProbing ? 'v3-spin-icon' : ''} />
                </button>
              )
            ) : (
              onRefreshModels && (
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
              )
            )}
          </div>

          {browsedChannel && browsedIsFactorySub ? (
            <div
              className={`v3-model-quota-strip mono ${
                browsedFactoryPools?.standard.exhausted && browsedFactoryPools?.core.exhausted
                  ? 'danger'
                  : browsedFactoryPools?.standard.exhausted ||
                      browsedFactoryPools?.standard.warning ||
                      browsedFactoryPools?.core.warning
                    ? 'warn'
                    : ''
              }`}
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 3 }}
            >
              {browsedFactoryPools ? (
                <>
                  {(
                    [
                      {
                        label: 'Standard（Claude/GPT）',
                        pool: browsedFactoryPools.standard,
                      },
                      {
                        label: 'Droid Core（DeepSeek/Qwen）',
                        pool: browsedFactoryPools.core,
                      },
                    ] as const
                  ).map(({ label, pool }) => {
                    const details: string[] = [];
                    if (pool.fiveHourUsedPct !== null) {
                      details.push(`5h 余 ${Math.max(0, Math.round(100 - pool.fiveHourUsedPct))}%`);
                    }
                    if (pool.weeklyUsedPct !== null) {
                      details.push(`周余 ${Math.max(0, Math.round(100 - pool.weeklyUsedPct))}%`);
                    }
                    if (pool.monthlyUsedPct !== null) {
                      details.push(`月余 ${Math.max(0, Math.round(100 - pool.monthlyUsedPct))}%`);
                    }
                    const resetCd = formatQuotaCountdown(pool.primaryResetAt);
                    return (
                      <div
                        key={label}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        <span>
                          {label}：
                          {pool.exhausted
                            ? '已耗尽'
                            : `剩余 ${pool.effectiveRemainingPct}%${details.length > 0 ? `（${details.join(' · ')}）` : ''}`}
                        </span>
                        {resetCd && resetCd !== '即将重置' && <span>{resetCd} 后重置</span>}
                      </div>
                    );
                  })}
                </>
              ) : (
                <span>Droid 官方订阅账号 · 点击右侧刷新同步 Standard / Droid Core 双池配额</span>
              )}
            </div>
          ) : browsedChannel ? (
            <div
              className={`v3-model-quota-strip v3-model-channel-strip mono ${
                browsedQuota?.exhausted || browsedChannel.usageSummary?.status === 'exhausted'
                  ? 'danger'
                  : browsedQuota?.warning || browsedChannel.usageSummary?.status === 'warning'
                    ? 'warn'
                    : ''
              }`}
            >
              <div className="v3-channel-carrier-row">
                <span className="v3-channel-carrier-label">落于 Harness：</span>
                <div className="v3-channel-carrier-pills" role="group" aria-label="选择自定义渠道落地的 Harness">
                  {CHANNEL_CARRIER_HARNESSES.map((carrier) => {
                    const active = browsedHarness === carrier;
                    return (
                      <button
                        key={carrier}
                        type="button"
                        className={`v3-channel-carrier-pill ${active ? 'active' : ''}`}
                        aria-pressed={active}
                        onClick={() => {
                          setChannelCarrierOverrides((prev) => ({
                            ...prev,
                            [browsedChannel.id]: carrier,
                          }));
                        }}
                      >
                        {HARNESS_SHORT[carrier]}
                      </button>
                    );
                  })}
                </div>
              </div>
              <span className="v3-channel-carrier-meta">
                {browsedQuota?.exhausted
                  ? '触发限流/额度不足'
                  : browsedChannel.usageSummary?.budgetUsedPercent !== null &&
                      browsedChannel.usageSummary?.budgetUsedPercent !== undefined
                    ? `软预算余 ${Math.max(0, Math.round(100 - browsedChannel.usageSummary.budgetUsedPercent))}%`
                    : `${browsedChannel.models.length} 模型`}
                {' · '}
                {browsedChannel.wireProtocol === 'auto'
                  ? '全协议自动'
                  : browsedChannel.wireProtocol.replace('openai_', '').replace('anthropic_', '')}
              </span>
            </div>
          ) : browsedHarness === 'antigravity' && agyPools.pools.length > 1 ? (
            <div
              className={`v3-model-quota-strip mono ${
                agyPools.pools.some((p) => p.exhausted)
                  ? 'danger'
                  : agyPools.pools.some((p) => p.warning)
                    ? 'warn'
                    : ''
              }`}
              style={{ flexDirection: 'column', alignItems: 'stretch', gap: 3 }}
            >
              {agyPools.pools.map((pool) => {
                const poolShort =
                  pool.quota.modelKey === 'gemini-models'
                    ? 'Gemini'
                    : pool.quota.modelKey === 'claude-gpt-models'
                      ? 'Claude/GPT'
                      : pool.displayTargetLabel;
                return (
                  <div
                    key={pool.quota.id}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <span>
                      {poolShort} {pool.windowLabel}：
                      {pool.exhausted
                        ? '已耗尽'
                        : `剩余 ${pool.effectiveRemainingPct ?? pool.remainingPct}%${pool.usedPct !== null ? `（已用 ${pool.usedPct}%）` : ''}`}
                    </span>
                    {pool.resetText && <span>{pool.resetText} 后重置</span>}
                  </div>
                );
              })}
            </div>
          ) : (
            browsedQuota &&
            (browsedQuota.exhausted || browsedQuota.remainingPct !== null) && (
              <div
                className={`v3-model-quota-strip mono ${browsedQuota.exhausted ? 'danger' : browsedQuota.warning ? 'warn' : ''}`}
              >
                <span>
                  {HARNESS_SHORT[browsedHarness]} {browsedQuota.windowLabel}：
                  {browsedQuota.exhausted
                    ? '已耗尽（建议切换其他引擎或自定义渠道）'
                    : `剩余 ${browsedQuota.effectiveRemainingPct ?? browsedQuota.remainingPct}%${browsedQuota.usedPct !== null ? `（已用 ${browsedQuota.usedPct}%）` : ''}`}
                </span>
                {browsedQuota.resetText && <span>{browsedQuota.resetText} 后重置</span>}
              </div>
            )
          )}

          <div ref={listRef} className="v3-model-list" role="listbox" aria-label="模型列表">
            {filteredModels.length === 0 ? (
              <div className="v3-model-empty">
                {browsedCatalog.models.length === 0
                  ? browsedChannel
                    ? `渠道「${browsedChannel.name}」暂未配置模型`
                    : `宿主机未安装 ${HARNESS_SHORT[browsedHarness]} CLI`
                  : '无匹配模型'}
              </div>
            ) : (
              filteredModels.map((m, idx) => {
                const isChecked = isMulti
                  ? parallelChoices.some(
                      (c) =>
                        (c.channelId ?? null) === browsedChannelId &&
                        c.harness === browsedHarness &&
                        c.model === m.id,
                    )
                  : (effectiveChannelId ?? null) === browsedChannelId &&
                    browsedHarness === effectiveHarness &&
                    m.id === effectiveModel;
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
                    onClick={(e) => handlePickRow(m.id, e.shiftKey || touchMultiMode)}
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

          {effortOptions.length > 1 && (
            <div className="v3-model-effort-bar" role="radiogroup" aria-label="推理强度 (Effort)">
              <span className="v3-model-effort-label">
                <SignalBarsIcon level={getEffortSignalLevel(activeDraftEffort)} size={11} />
                <span>Effort</span>
              </span>
              <div className="v3-model-effort-pills">
                {effortOptions.map((eff) => {
                  const selected = eff === activeDraftEffort;
                  return (
                    <button
                      key={eff}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`v3-model-effort-pill mono ${selected ? 'active' : ''}`}
                      onClick={() => handlePickEffort(eff)}
                    >
                      {EFFORT_SHORT_LABELS[eff] ?? eff}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div className="v3-model-footer">
            <span className="v3-model-footer-hint">
              {composerMode === 'new'
                ? isMobileSheet
                  ? touchMultiMode
                    ? '多选模式：点击模型可勾选并行创建'
                    : '点击右侧「多选」可并行创建多模型会话'
                  : 'Shift+点击可多选并行创建独立 Worktree 会话'
                : effectiveHarness === 'droid' &&
                    browsedHarness === 'droid' &&
                    (!browsedChannel || browsedIsFactorySub) &&
                    (!activeChannel || activeChannel.wireProtocol === 'factory_subscription')
                  ? '同机 Droid 多账号共享本地会话，切换将免 Handoff 原线程无损续接'
                  : '跨引擎选择将通过 Portable Handoff 自动交接'}
            </span>
            <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
              {composerMode === 'new' && isMobileSheet && (
                <button
                  type="button"
                  className={`cc-mini-btn ${touchMultiMode ? 'active' : ''}`}
                  aria-pressed={touchMultiMode}
                  onClick={() => setTouchMultiMode((v) => !v)}
                >
                  {touchMultiMode ? '完成多选' : '多选'}
                </button>
              )}
              {isMulti && (
                <button
                  type="button"
                  className="cc-mini-btn"
                  onClick={() => {
                    onChangeParallelChoices([]);
                    setTouchMultiMode(false);
                  }}
                >
                  清空多选
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div ref={wrapRef} className="v3-model-picker-wrap">
      <button
        type="button"
        className={`cc-inline-select v3-model-picker-trigger v5-model-pill mono ${pendingCrossHarness ? 'v3-select-pending' : ''} ${isMulti ? 'is-multi' : ''}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="切换执行器与模型"
        data-tip={
          isMulti
            ? `已多选 ${parallelChoices.length} 个模型`
            : `${activeChannel ? `${activeChannel.name} (${HARNESS_SHORT[effectiveHarness]})` : HARNESS_SHORT[effectiveHarness]} · ${effectiveModel} · 推理 ${effectiveEffort}`
        }
        data-kbd="⌘⇧M"
        onClick={() => onOpenChange(!open)}
      >
        <V5HarnessBadge harness={effectiveHarness} size="xs" />
        <span className="v3-model-trigger-text">{triggerLabel}</span>
        {effectiveEffort && !isMulti && (
          <SignalBarsIcon level={getEffortSignalLevel(effectiveEffort)} size={10} />
        )}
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
                  className="v3-model-sheet-backdrop is-child-sheet"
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
