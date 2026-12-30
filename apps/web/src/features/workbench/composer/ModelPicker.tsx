import type { HarnessKind } from '@cc-agent/protocol';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon, ChevronDownIcon, CloseIcon, RefreshIcon, SearchIcon, SignalBarsIcon, SlidersIcon, SwapIcon } from '../../../components/ui/icons';
import { getEffortSignalLevel, HarnessBadge as V5HarnessBadge, HarnessGlyph } from '../../../components/ui/IconFirst';
import type {
  HostItem,
  ModelChannelItem,
  QuotaStateItem,
  StoredHarnessCatalogItem,
} from '../../../lib/api';
import {
  acquireModelSheetBodyLock,
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  VISUAL_VIEWPORT_EVENT,
  useBackDismiss,
  useIsMobileTouch,
} from '../../../lib/mobileTouch';
import { useModalFocus } from '../../../lib/useModalFocus';
import {
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../../lib/modelCatalog';
import { formatUiError } from '../../../lib/uiError';
import {
  extractFactoryDualPools,
  formatQuotaCountdown,
  formatQuotaRemainingWithUsed,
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
const EMPTY_PARALLEL_CHOICES: ParallelModelChoice[] = [];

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
  disabled?: boolean;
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
  anchorEl?: HTMLElement | null;
  recoveryBannerText?: string | null;
  disableMultiSelect?: boolean;
  withinModal?: boolean;
  pendingCrossHarness: boolean;
  parallelChoices?: ParallelModelChoice[];
  onChangeParallelChoices?: (next: ParallelModelChoice[]) => void;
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
  disabled = false,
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
  anchorEl = null,
  recoveryBannerText = null,
  disableMultiSelect = false,
  withinModal = false,
  pendingCrossHarness,
  parallelChoices = EMPTY_PARALLEL_CHOICES,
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
  const [probingChannelId, setProbingChannelId] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [highlightIdx, setHighlightIdx] = useState(0);
  const [draftEffortByTarget, setDraftEffortByTarget] = useState<Record<string, string>>({});
  const [touchMultiMode, setTouchMultiMode] = useState(false);
  const [desktopPos, setDesktopPos] = useState<{
    left: number;
    top?: number;
    bottom?: number;
    width: number;
    maxHeight: number;
  } | null>(null);
  const isMobileSheet = useIsMobileTouch(860);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);

  const closePicker = useCallback(
    (restoreFocus = false) => {
      onOpenChange(false);
      if (restoreFocus) {
        const trigger = anchorEl ?? triggerRef.current;
        window.requestAnimationFrame(() => {
          if (trigger?.isConnected) trigger.focus({ preventScroll: true });
        });
      }
    },
    [anchorEl, onOpenChange],
  );

  // Keep hardware Tab inside the sheet without opening the soft keyboard.
  // Escape and focus restoration also serve recovery pickers with a separate anchor.
  useModalFocus({
    open: open && (isMobileSheet || withinModal),
    containerRef: popoverRef,
    initialFocusSelector: isMobileSheet ? '.v3-model-sheet-close' : '.v3-model-search-input',
    handleEscape: false,
    restoreFocus: false,
  });
  useBackDismiss(open && isMobileSheet, () => closePicker(true), 'model-picker-sheet');

  const enabledChannels = useMemo(
    () => modelChannels.filter((c) => c.enabled),
    [modelChannels],
  );

  const hasEffectiveChannel = useMemo(
    () => Boolean(effectiveChannelId && modelChannels.some((c) => c.id === effectiveChannelId)),
    [effectiveChannelId, modelChannels],
  );

  // Reset mobile multi-select mode whenever picker closes or leaves `new` mode
  useEffect(() => {
    if (!open || composerMode !== 'new') {
      setTouchMultiMode(false);
    }
  }, [open, composerMode]);

  // Initialize browsed target & search ONLY on closed -> open transition (so multi-select updates do not wipe query)
  useEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!open || prevOpen) return;

    const initTarget: BrowsedTarget =
      effectiveChannelId && hasEffectiveChannel
        ? { kind: 'channel', channelId: effectiveChannelId }
        : { kind: 'builtin', harness: effectiveHarness };
    setBrowsedTarget(initTarget);
    if (
      effectiveChannelId &&
      hasEffectiveChannel &&
      (effectiveHarness === 'codex' ||
        effectiveHarness === 'claude' ||
        effectiveHarness === 'droid' ||
        effectiveHarness === 'dsh')
    ) {
      setChannelCarrierOverrides((prev) =>
        prev[effectiveChannelId] === effectiveHarness
          ? prev
          : { ...prev, [effectiveChannelId]: effectiveHarness },
      );
    }
    setQuery('');
    setProbeError(null);
    setHighlightIdx(0);
    setDraftEffortByTarget({});

    const initRaf = window.requestAnimationFrame(() => {
      railRef.current
        ?.querySelector<HTMLElement>('.v3-model-rail-btn.active')
        ?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
      listRef.current
        ?.querySelector<HTMLElement>('.v3-model-row.selected')
        ?.scrollIntoView?.({ block: 'nearest' });
    });

    if (isFinePointerDevice() && !isMobileSheet) {
      const timer = window.setTimeout(() => {
        searchInputRef.current?.focus();
      }, 0);
      return () => {
        window.cancelAnimationFrame(initRaf);
        window.clearTimeout(timer);
      };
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
    return () => window.cancelAnimationFrame(initRaf);
  }, [open, effectiveHarness, effectiveChannelId, hasEffectiveChannel, isMobileSheet]);

  // Compute viewport-clamped desktop fixed coordinates so `.cc-center-pane { overflow: hidden }` never clips popover
  useLayoutEffect(() => {
    const targetAnchor = anchorEl ?? triggerRef.current;
    if (!open || isMobileSheet || !targetAnchor || typeof window === 'undefined') {
      setDesktopPos(null);
      return;
    }
    const update = () => {
      const el = anchorEl ?? triggerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;
      const vv = window.visualViewport;
      const vw = vv ? Math.round(vv.width) : window.innerWidth || 1280;
      const vh = vv ? Math.round(vv.height) : window.innerHeight || 800;
      const offsetTop = vv ? Math.round(vv.offsetTop) : 0;
      const margin = 12;
      const width = Math.min(484, Math.max(0, vw - margin * 2));
      const offsetLeft = vv ? Math.round(vv.offsetLeft) : 0;
      const left = Math.max(offsetLeft + margin, Math.min(rect.left, offsetLeft + vw - width - margin));
      const spaceAbove = Math.max(0, rect.top - (offsetTop + margin) - 8);
      const spaceBelow = Math.max(0, offsetTop + vh - margin - rect.bottom - 8);
      const openBelow = spaceAbove < 280 && spaceBelow > spaceAbove;
      const maxHeight = Math.min(460, Math.floor(openBelow ? spaceBelow : spaceAbove));
      if (openBelow) {
        setDesktopPos({ left, top: rect.bottom + 8, width, maxHeight });
      } else {
        setDesktopPos({ left, bottom: (window.innerHeight || vh) - rect.top + 8, width, maxHeight });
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
  }, [open, isMobileSheet, anchorEl]);

  // Ref-counted lock for background timeline touch gestures while mobile model bottom sheet is open
  useEffect(() => {
    if (!open || !isMobileSheet) return;
    return acquireModelSheetBodyLock();
  }, [open, isMobileSheet]);

  // Close on click/tap outside, Escape (capture + IME guard), or Mod+Shift+M toggle
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        wrapRef.current?.contains(target) ||
        popoverRef.current?.contains(target) ||
        backdropRef.current?.contains(target) ||
        anchorEl?.contains(target)
      ) {
        return;
      }
      closePicker(false);
    };
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePicker(true);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        e.stopPropagation();
        closePicker(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyCapture, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyCapture, true);
    };
  }, [open, closePicker]);

  // Bulletproof iOS Safari touch-scroll isolation: keep scroll inside model list / harness rail,
  // and block overscroll or non-scrollable drags from bleeding into the background history timeline.
  useEffect(() => {
    if (!open) return;
    const popoverEl = popoverRef.current;
    const backdropEl = backdropRef.current;
    if (!popoverEl) return;

    const detachPopover = attachTouchScrollGuard(popoverEl, {
      // Tabs normally pan horizontally. A wrapped rail must still consume vertical scroll.
      verticalScrollSelectors: [
        '.v3-model-quota-strip',
        '.v3-model-list',
        '.v3-model-meta',
        '.v3-model-rail',
        '.v3-model-popover-body',
      ],
      horizontalScrollSelectors: ['.v3-model-channel-tabs', '.v3-model-engine-tabs'],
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

  useEffect(() => {
    setProbeError(null);
  }, [browsedChannelId, browsedHarness]);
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
        modelCatalogs,
        activeHost?.id,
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

  // When searching yields 0 matches in current tab, surface matches from other engines/channels for 1-click switch
  const crossTargetMatches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || filteredModels.length > 0) return [];
    const hits: Array<{ target: BrowsedTarget; label: string; count: number }> = [];
    for (const h of availableHarnesses) {
      if (browsedTarget.kind === 'builtin' && browsedTarget.harness === h) continue;
      const cat = resolveHarnessModels(modelCatalogs, activeHost?.id, h);
      const count = cat.models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          (m.displayName && m.displayName.toLowerCase().includes(q)),
      ).length;
      if (count > 0) {
        hits.push({ target: { kind: 'builtin', harness: h }, label: HARNESS_SHORT[h], count });
      }
    }
    for (const ch of enabledChannels) {
      if (browsedTarget.kind === 'channel' && browsedTarget.channelId === ch.id) continue;
      const cat = resolveChannelModels(ch, undefined, modelCatalogs, activeHost?.id);
      const count = cat.models.filter(
        (m) =>
          m.id.toLowerCase().includes(q) ||
          (m.displayName && m.displayName.toLowerCase().includes(q)),
      ).length;
      if (count > 0) {
        hits.push({ target: { kind: 'channel', channelId: ch.id }, label: ch.name, count });
      }
    }
    return hits;
  }, [query, filteredModels.length, availableHarnesses, browsedTarget, modelCatalogs, activeHost?.id, enabledChannels]);

  const browsedTargetKey = browsedChannelId ? `ch:${browsedChannelId}` : `h:${browsedHarness}`;
  const currentTabDraftEffort = draftEffortByTarget[browsedTargetKey] ?? '';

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
    if (currentTabDraftEffort && effortOptions.includes(currentTabDraftEffort)) {
      return currentTabDraftEffort;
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
    currentTabDraftEffort,
    isBrowsingCurrentCtx,
    effectiveEffort,
    effortTargetModel,
  ]);

  function handlePickEffort(nextEff: string) {
    setDraftEffortByTarget((prev) => ({ ...prev, [browsedTargetKey]: nextEff }));
    if (isBrowsingCurrentCtx) {
      onChangeEffort?.(nextEff);
    }
  }

  function resolveEffortFor(modelId: string): string {
    const efforts = browsedCatalog.effortsForModel(modelId);
    const meta = browsedCatalog.models.find((x) => x.id === modelId);
    if (currentTabDraftEffort && efforts.includes(currentTabDraftEffort)) {
      return currentTabDraftEffort;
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
    if (composerMode === 'new' && shiftKey && !disableMultiSelect && onChangeParallelChoices) {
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
        if (baseList.length >= 6) {
          setProbeError('并行创建最多支持同时选择 6 个模型，请先取消一个后再添加');
          return;
        }
        next = [
          ...baseList,
          {
            harness: browsedHarness,
            ...(browsedChannelId ? { channelId: browsedChannelId } : {}),
            model: modelId,
            effort,
          },
        ];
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
      onChangeParallelChoices?.([]);
    }
    emitSelect(browsedHarness, modelId, effort, browsedChannelId);
    closePicker(true);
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
      : isMobileSheet
        ? effectiveModel || HARNESS_SHORT[effectiveHarness] || '未安装'
        : `${HARNESS_SHORT[effectiveHarness] ?? effectiveHarness} · ${effectiveModel || '未安装'}`;

  // Scroll keyboard-highlighted row into view (and active rail tab when target changes)
  useEffect(() => {
    if (!open || !popoverRef.current) return;
    const el = popoverRef.current.querySelector<HTMLElement>('.v3-model-row.focused');
    el?.scrollIntoView?.({ block: 'nearest' });
  }, [open, highlightIdx]);

  useEffect(() => {
    if (!open || !railRef.current) return;
    railRef.current
      .querySelector<HTMLElement>('.v3-model-rail-btn.active')
      ?.scrollIntoView?.({ inline: 'nearest', block: 'nearest' });
  }, [open, browsedTargetKey]);

  const handlePopoverKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const targetEl = e.target as HTMLElement;
    // Move within the active group only. Browsing a tab never commits a model.
    const item = targetEl.closest<HTMLButtonElement>('[role="tab"], [role="radio"]');
    if (item) {
      const group = item.closest('[role="tablist"], [role="radiogroup"]');
      const buttons = Array.from(group?.querySelectorAll<HTMLButtonElement>('[role="tab"], [role="radio"]') ?? []);
      if (!buttons.length) return;
      let index = buttons.indexOf(item);
      switch (e.key) {
        case 'Home': index = 0; break;
        case 'End': index = buttons.length - 1; break;
        case 'ArrowLeft':
        case 'ArrowUp': index = (index + buttons.length - 1) % buttons.length; break;
        case 'ArrowRight':
        case 'ArrowDown': index = (index + 1) % buttons.length; break;
        default: return;
      }
      e.preventDefault();
      const next = buttons[index];
      next?.focus();
      next?.click();
      return;
    }
    if (targetEl.tagName === 'BUTTON' && !targetEl.matches('.v3-model-row')) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setHighlightIdx((i) => (filteredModels.length > 0 ? (i + 1) % filteredModels.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setHighlightIdx((i) =>
        filteredModels.length > 0 ? (i - 1 + filteredModels.length) % filteredModels.length : 0,
      );
    } else if (e.key === 'Enter' && targetEl === searchInputRef.current) {
      e.preventDefault();
      const picked = filteredModels[highlightIdx] ?? filteredModels[0];
      if (picked) {
        handlePickRow(picked.id, e.shiftKey);
      }
    }
  };

  const isCurrentChannelProbing = Boolean(browsedChannel && probingChannelId === browsedChannel.id);

  const channelSettings = onOpenChannelSettings && (
    <button
      type="button"
      className="v3-model-rail-add-btn"
      aria-label="渠道设置"
      title="打开设置添加或管理自定义模型渠道"
      onClick={() => {
        onOpenChange(false);
        onOpenChannelSettings();
      }}
    >
      <SlidersIcon size={16} />
    </button>
  );

  const popoverContent = open ? (
    <div
      ref={popoverRef}
      className={`v3-model-popover ${isMobileSheet ? 'is-mobile-sheet' : ''}${desktopPos ? ' is-fixed-clamped' : ''}`}
      role="dialog"
      aria-modal={isMobileSheet || withinModal || undefined}
      aria-label="执行器与模型选择器"
      data-layout="tabs"
      onKeyDown={handlePopoverKeyDown}
      style={
        !isMobileSheet && desktopPos
          ? {
              position: 'fixed',
              left: desktopPos.left,
              right: 'auto',
              width: desktopPos.width,
              maxHeight: desktopPos.maxHeight,
              zIndex: 130,
              ...(desktopPos.top !== undefined ? { top: desktopPos.top, bottom: 'auto' } : {}),
              ...(desktopPos.bottom !== undefined ? { bottom: desktopPos.bottom, top: 'auto' } : {}),
            }
          : undefined
      }
    >
      {isMobileSheet && (
        <div className="v3-model-sheet-head">
          <div className="v3-model-sheet-title-row">
            <span className="v3-model-sheet-title">选择模型</span>
            {channelSettings}
            <button
              type="button"
              className="v3-model-sheet-close"
              aria-label="关闭模型选择器"
              onClick={() => closePicker(true)}
            >
              <CloseIcon size={18} />
            </button>
          </div>
        </div>
      )}
      {recoveryBannerText && (
        <div
          className="v3-model-quota-strip"
          role="status"
          style={{
            borderBottom: '1px solid var(--hair)',
            background: 'color-mix(in srgb, var(--accent) 10%, var(--surface))',
            color: 'var(--ink)',
            fontWeight: 600,
            padding: '7px 12px',
          }}
        >
          <span>{recoveryBannerText}</span>
        </div>
      )}
      <div className="v3-model-popover-body">
        <div className="v3-model-search-bar">
          <div className="v3-model-filter">
            <SearchIcon size={16} />
            <input
              ref={searchInputRef}
              type="text"
              className="v3-model-search-input"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={query}
              placeholder={`搜索 ${browsedLabel} 模型…`}
              aria-label={`搜索 ${browsedLabel} 模型`}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="cc-mini-btn v3-search-clear-btn"
                aria-label="清空模型搜索"
                title="清空搜索"
                onClick={() => {
                  setQuery('');
                  searchInputRef.current?.focus();
                }}
              >
                <CloseIcon size={14} />
              </button>
            )}
          </div>
          {browsedChannel ? (
            onProbeChannelModels && (
              <button
                type="button"
                className="cc-mini-btn"
                disabled={isCurrentChannelProbing}
                title={
                  browsedIsFactorySub
                    ? `刷新 ${browsedChannel.name} 的 Standard / Droid Core 双池配额与模型目录`
                    : `探测并刷新 ${browsedChannel.name} 的 /models 列表`
                }
                aria-label="探测自定义渠道模型列表"
                onClick={async () => {
                  const targetId = browsedChannel.id;
                  setProbingChannelId(targetId);
                  setProbeError(null);
                  try {
                    await onProbeChannelModels(targetId);
                  } catch (err) {
                    setProbeError(formatUiError(err, '探测渠道模型失败'));
                  } finally {
                    setProbingChannelId((cur) => (cur === targetId ? null : cur));
                  }
                }}
              >
                <RefreshIcon size={16} className={isCurrentChannelProbing ? 'v3-spin-icon' : ''} />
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
                onClick={async () => {
                  setProbeError(null);
                  try {
                    await onRefreshModels(activeHost?.id, browsedHarness);
                  } catch (err) {
                    setProbeError(formatUiError(err, '刷新实时模型目录失败'));
                  }
                }}
              >
                <RefreshIcon size={16} className={modelsRefreshing ? 'v3-spin-icon' : ''} />
              </button>
            )
          )}
        </div>
        <div className="v3-model-sources">
          <div
            ref={railRef}
            className="v3-model-rail"
            role="tablist"
            aria-orientation="horizontal"
            aria-label="选择执行器或模型渠道"
          >
            <div className="v3-model-engine-tabs" role="presentation">
              {availableHarnesses.map((h) => {
                const countInMulti = isMulti
                  ? parallelChoices.filter((c) => !c.channelId && c.harness === h).length
                  : 0;
                const isSelectedRail = browsedTarget.kind === 'builtin' && browsedTarget.harness === h;
                const quota = getHarnessQuotaMeta(h);
                const notInstalled = activeHost?.clis?.find((cli) => cli.kind === h)?.installed === false;
                const status = notInstalled
                  ? 'missing'
                  : quota?.exhausted
                    ? 'exhausted'
                    : quota?.warning
                      ? 'warning'
                      : undefined;
                const quotaText = quota && (quota.exhausted || quota.remainingPct !== null)
                  ? `${quota.windowLabel}：${quota.exhausted ? '已耗尽' : formatQuotaRemainingWithUsed(quota)}${quota.resetText ? ` · ${quota.resetText} 后重置` : ''}`
                  : undefined;
                const description = [
                  notInstalled ? '未安装' : quotaText,
                  countInMulti > 0 ? `已选 ${countInMulti} 个模型` : undefined,
                ].filter(Boolean).join(' · ');
                return (
                  <button
                    key={h}
                    type="button"
                    role="tab"
                    aria-selected={isSelectedRail}
                    aria-description={description || undefined}
                    title={description || undefined}
                    tabIndex={isSelectedRail ? 0 : -1}
                    data-status={status}
                    className={`v3-model-rail-btn ${isSelectedRail ? 'active' : ''} ${notInstalled ? 'is-missing' : ''}`}
                    onClick={() => setBrowsedTarget({ kind: 'builtin', harness: h })}
                  >
                    {!isMobileSheet && <V5HarnessBadge harness={h} size="xs" />}
                    <span className="v3-model-rail-name">{HARNESS_SHORT[h]}</span>
                    {countInMulti > 0 && (
                      <span className="v3-model-rail-badge mono" aria-hidden="true">{countInMulti}</span>
                    )}
                  </button>
                );
              })}
            </div>
            {enabledChannels.length > 0 && (
              <div className="v3-model-channels" role="presentation">
                <span className="v3-model-channel-caption" aria-hidden="true">渠道</span>
                <div className="v3-model-channel-tabs" role="presentation">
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
                        tabIndex={isSelectedRail ? 0 : -1}
                        title={
                          chFactoryPools
                            ? `${ch.name} · Standard 剩余 ${chFactoryPools.standard.effectiveRemainingPct}% · Droid Core 剩余 ${chFactoryPools.core.effectiveRemainingPct}%`
                            : `${ch.name} · 承载 CLI: ${HARNESS_SHORT[ch.carrierHarness]} · ${ch.baseUrl}`
                        }
                        className={`v3-model-rail-btn ${isSelectedRail ? 'active' : ''} ${notInstalled ? 'is-missing' : ''}`}
                        onClick={() => setBrowsedTarget({ kind: 'channel', channelId: ch.id })}
                      >
                        <span className="v3-model-rail-name" title={ch.name}>{ch.name}</span>
                        <span className="v3-model-rail-tags">
                          {countInMulti > 0 && (
                            <span className="v3-model-rail-badge mono">{countInMulti}</span>
                          )}
                          {notInstalled ? (
                            <span className="v3-model-quota-tag muted">未安装</span>
                          ) : isExhausted ? (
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
                </div>
              </div>
            )}
          </div>
          {!isMobileSheet && channelSettings}
        </div>

        <div className="v3-model-pane">
          <div className="v3-model-meta">
            {probeError && (
              <div className="v3-model-quota-strip danger" role="alert" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ overflowWrap: 'anywhere' }}>{probeError}</span>
                <button
                  type="button"
                  className="cc-mini-btn"
                  aria-label="关闭模型提示"
                  onClick={() => setProbeError(null)}
                >
                  <CloseIcon size={10} />
                </button>
              </div>
            )}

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
                      const carrierCli = activeHost?.clis?.find((c) => c.kind === carrier);
                      const carrierMissing = Boolean(carrierCli && carrierCli.installed === false);
                      return (
                        <button
                          key={carrier}
                          type="button"
                          className={`v3-channel-carrier-pill ${active ? 'active' : ''} ${carrierMissing ? 'is-missing' : ''}`}
                          aria-pressed={active}
                          title={
                            carrierMissing
                              ? `${HARNESS_SHORT[carrier]} CLI 未在当前宿主机安装`
                              : `由 ${HARNESS_SHORT[carrier]} CLI 承载此渠道`
                          }
                          onClick={() => {
                            setChannelCarrierOverrides((prev) => ({
                              ...prev,
                              [browsedChannel.id]: carrier,
                            }));
                          }}
                        >
                          {HARNESS_SHORT[carrier]}
                          {carrierMissing ? ' (未装)' : ''}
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
                          : formatQuotaRemainingWithUsed(pool)}
                      </span>
                      {pool.resetText && <span>{pool.resetText} 后重置</span>}
                    </div>
                  );
                })}
              </div>
            ) : activeHost?.clis?.find((cli) => cli.kind === browsedHarness)?.installed === false ? (
              <div className="v3-model-quota-strip muted" role="status">
                {HARNESS_SHORT[browsedHarness]} 未安装 · {activeHost.name}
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
                      : formatQuotaRemainingWithUsed(browsedQuota)}
                  </span>
                  {browsedQuota.resetText && <span>{browsedQuota.resetText} 后重置</span>}
                </div>
              )
            )}

          </div>
          <div ref={listRef} className="v3-model-list" role="listbox" aria-label="模型列表">
            {filteredModels.length === 0 ? (
              <div className="v3-model-empty">
                <div>
                  {browsedCatalog.models.length === 0
                    ? browsedChannel
                      ? `渠道「${browsedChannel.name}」暂未配置模型`
                      : activeHost && !activeHost.online
                        ? `宿主机 ${activeHost.name} 当前离线，无法拉取 ${HARNESS_SHORT[browsedHarness]} 模型目录`
                        : `宿主机尚未检测到 ${HARNESS_SHORT[browsedHarness]} 模型（未安装 CLI 或尚未同步目录）`
                    : `在 ${browsedLabel} 中无匹配「${query.trim()}」的模型`}
                </div>
                {crossTargetMatches.length > 0 && (
                  <div className="v3-model-cross-hits">
                    <span className="v3-model-cross-hits-label">在其他引擎/渠道中找到：</span>
                    {crossTargetMatches.map((hit) => (
                      <button
                        key={hit.target.kind === 'builtin' ? hit.target.harness : hit.target.channelId}
                        type="button"
                        className="cc-mini-btn"
                        onClick={() => setBrowsedTarget(hit.target)}
                      >
                        {hit.label} ({hit.count})
                      </button>
                    ))}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 6, justifyContent: 'center', marginTop: 8 }}>
                  {query.trim() && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => {
                        setQuery('');
                        searchInputRef.current?.focus();
                      }}
                    >
                      清空搜索
                    </button>
                  )}
                  {!browsedChannel && browsedCatalog.models.length === 0 && onRefreshModels && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      disabled={modelsRefreshing}
                      onClick={async () => {
                        setProbeError(null);
                        try {
                          await onRefreshModels(activeHost?.id, browsedHarness);
                        } catch (err) {
                          setProbeError(formatUiError(err, '刷新实时模型目录失败'));
                        }
                      }}
                    >
                      {modelsRefreshing ? '刷新中…' : '刷新模型列表'}
                    </button>
                  )}
                  {browsedChannel && browsedCatalog.models.length === 0 && onOpenChannelSettings && (
                    <button
                      type="button"
                      className="cc-mini-btn"
                      onClick={() => {
                        closePicker(false);
                        onOpenChannelSettings();
                      }}
                    >
                      去配置渠道模型
                    </button>
                  )}
                </div>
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
                const rowLabel = formatModelOptionLabel(m).replace(/^◎ /, '');
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="option"
                    aria-selected={isChecked}
                    title={rowLabel}
                    className={`v3-model-row ${!isMobileSheet && idx === highlightIdx ? 'focused' : ''} ${isChecked ? 'selected' : ''}`}
                    onPointerEnter={(e) => {
                      if (e.pointerType === 'mouse') setHighlightIdx(idx);
                    }}
                    onClick={(e) => handlePickRow(m.id, e.shiftKey || touchMultiMode)}
                  >
                    <span className="v3-model-row-check" aria-hidden="true">
                      {isChecked ? <CheckIcon size={16} /> : null}
                    </span>
                    <span className="v3-model-row-label">{rowLabel}</span>
                    {m.isDefault && <span className="v3-model-default-tag">默认</span>}
                  </button>
                );
              })
            )}
          </div>

          {effortOptions.length > 1 && (
            <div className="v3-model-effort-bar" role="radiogroup" aria-label="推理强度 (Effort)">
              <span className="v3-model-effort-label">推理强度</span>
              <div className="v3-model-effort-pills">
                {effortOptions.map((eff) => {
                  const selected = eff === activeDraftEffort;
                  return (
                    <button
                      key={eff}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      tabIndex={selected ? 0 : -1}
                      className={`v3-model-effort-pill ${selected ? 'active' : ''}`}
                      onClick={() => handlePickEffort(eff)}
                    >
                      {EFFORT_SHORT_LABELS[eff] ?? eff}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {(composerMode !== 'new' || !disableMultiSelect || isMulti) && (
            <div className="v3-model-footer">
              <span className="v3-model-footer-hint">
                {composerMode !== 'new' && <SwapIcon size={15} />}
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
                    : '跨引擎切换时将自动交接上下文'}
              </span>
              <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                {composerMode === 'new' && isMobileSheet && !disableMultiSelect && onChangeParallelChoices && (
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
                      onChangeParallelChoices?.([]);
                      setTouchMultiMode(false);
                    }}
                  >
                    清空多选
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  ) : null;

  return (
    <div ref={wrapRef} className="v3-model-picker-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`cc-inline-select v3-model-picker-trigger v5-model-pill mono ${pendingCrossHarness ? 'v3-select-pending' : ''} ${isMulti ? 'is-multi' : ''}`}
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="切换执行器与模型"
        aria-description={effectiveEffort && !isMulti ? `${triggerLabel} · 推理 ${effectiveEffort}` : triggerLabel}
        data-tip={
          isMulti
            ? `已多选 ${parallelChoices.length} 个模型`
            : `${activeChannel ? `${activeChannel.name} (${HARNESS_SHORT[effectiveHarness]})` : HARNESS_SHORT[effectiveHarness]} · ${effectiveModel} · 推理 ${effectiveEffort}`
        }
        data-kbd={withinModal ? undefined : '⌘⇧M'}
        onClick={() => onOpenChange(!open)}
      >
        <span className="v3-model-trigger-mark" aria-hidden="true">
          <HarnessGlyph harness={effectiveHarness} size={17} />
        </span>
        <span className="v3-model-trigger-text">{triggerLabel}</span>
        {effectiveEffort && !isMulti && (
          <span className="cc-model-effort-indicator">
            <SignalBarsIcon level={getEffortSignalLevel(effectiveEffort)} size={13} />
            <span>{EFFORT_SHORT_LABELS[effectiveEffort] ?? effectiveEffort}</span>
          </span>
        )}
        <span className="v3-model-trigger-caret" aria-hidden="true">
          <ChevronDownIcon size={11} />
        </span>
      </button>

      {open &&
        ((isMobileSheet || withinModal) && typeof document !== 'undefined'
          ? createPortal(
              <>
                <div
                  ref={backdropRef}
                  className={`v3-model-sheet-backdrop is-child-sheet${isMobileSheet ? '' : ' is-anchored-picker'}`}
                  aria-hidden="true"
                  onClick={() => closePicker(true)}
                />
                {popoverContent}
              </>,
              document.body,
            )
          : popoverContent)}
    </div>
  );
}
