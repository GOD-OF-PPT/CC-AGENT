import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  quotasApi,
  type HostItem,
  type ModelChannelItem,
  type ModelGroupItem,
  type QuotaStateItem,
  type StoredHarnessCatalogItem,
} from '../../lib/api';
import { hasActiveConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { RefreshIcon, ZapIcon } from '../../components/ui/icons';
import {
  Banner,
  Button,
  FieldHint,
  StatePanel,
  StudioSelect,
} from '../../components/ui/primitives';
import { useIsMobileTouch } from '../../lib/mobileTouch';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import {
  EFFORT_LABELS,
  EMERGENCY_BASELINES,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { SETTINGS_HARNESS_LABELS } from '../modals/settingsDiagnostics';
import '../modals/settings-modal.css';
import { CodexQuotaInfoButton } from './CodexQuotaInfoPopover';

const STANDALONE_HIGHER_OVERLAY_SELECTOR =
  '[aria-modal="true"], .v3-modal-backdrop, .v3-shortcuts-backdrop, .v3-jump-backdrop, .v3-approval-sheet-backdrop, .v3-confirm-modal-backdrop, .v3-takeover-backdrop';

function isInlineAddBoxTopmost(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return false;
  const ownLayer = el.closest('.v3-settings-backdrop, .v3-modal-backdrop, [aria-modal="true"]');
  if (ownLayer) {
    if (!isTopmostModalContainer(el)) return false;
    const foreignModals = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).filter(
      (node) => {
        if (node === ownLayer || node.contains(el) || el.contains(node)) return false;
        const st = window.getComputedStyle(node);
        return st.display !== 'none' && st.visibility !== 'hidden';
      },
    );
    if (foreignModals.length > 0) {
      const ownZ = Number.parseInt(window.getComputedStyle(ownLayer).zIndex, 10) || 0;
      const hasHigher = foreignModals.some((m) => {
        const z = Number.parseInt(window.getComputedStyle(m).zIndex, 10) || 0;
        if (z > ownZ) return true;
        if (z === ownZ) {
          return Boolean(ownLayer.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        return false;
      });
      if (hasHigher) return false;
    }
    return true;
  }
  const openOverlays = Array.from(
    document.querySelectorAll<HTMLElement>(STANDALONE_HIGHER_OVERLAY_SELECTOR),
  ).filter((node) => {
    if (node.contains(el) || el.contains(node)) return false;
    const st = window.getComputedStyle(node);
    return st.display !== 'none' && st.visibility !== 'hidden';
  });
  return openOverlays.length === 0;
}

function formatQuotaSampleTime(iso: string, nowMs: number): { text: string; isStale: boolean } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { text: iso, isStale: false };
  const ageMs = Math.max(0, nowMs - d.getTime());
  const isStale = ageMs > 60 * 60 * 1000;
  const now = new Date(nowMs);
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hhmm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (sameDay) return { text: `${hhmm} 更新`, isStale };
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return { text: `${mm}-${dd} ${hhmm} 更新`, isStale };
}

export function QuotaPage({
  hosts,
  liveQuotas,
  modelChannels = [],
  modelCatalogs = [],
  embedded = false,
  onNavigateHosts,
  onOpenSubscriptionBoard,
  onToast,
}: {
  hosts: HostItem[];
  liveQuotas?: QuotaStateItem[];
  modelChannels?: ModelChannelItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  embedded?: boolean;
  onNavigateHosts?: () => void;
  onOpenSubscriptionBoard?: () => void;
  onToast?: (msg: string) => void;
}) {
  const [items, setItems] = useState<QuotaStateItem[]>(() => liveQuotas ?? []);
  const isMobileTouch = useIsMobileTouch();
  const [groups, setGroups] = useState<ModelGroupItem[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
  const [addingSlug, setAddingSlug] = useState<string | null>(null);
  const [addTargetKey, setAddTargetKey] = useState<string>('builtin:codex');
  const [addModel, setAddModel] = useState<string>(EMERGENCY_BASELINES.codex.model);
  const [addEffort, setAddEffort] = useState<string>('high');
  const [addInlineError, setAddInlineError] = useState<string | null>(null);
  const [savingGroupSlug, setSavingGroupSlug] = useState<string | null>(null);
  const [clearingId, setClearingId] = useState<string | null>(null);
  const [initialLoading, setInitialLoading] = useState(() => !liveQuotas);
  const [loadFailed, setLoadFailed] = useState(false);
  const [groupsLoading, setGroupsLoading] = useState(true);
  const [groupsError, setGroupsError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [awaitingReport, setAwaitingReport] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [warnNotice, setWarnNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hostFilterId, setHostFilterId] = useState<string>('all');
  const [collapsedHostIds, setCollapsedHostIds] = useState<Record<string, boolean>>({});
  const [collapsedGroupSlugs, setCollapsedGroupSlugs] = useState<Record<string, boolean>>({});
  const [expandedHostQuotas, setExpandedHostQuotas] = useState<Record<string, boolean>>({});
  const addBoxRef = useRef<HTMLDivElement | null>(null);
  const addTriggerRef = useRef<HTMLButtonElement | null>(null);
  const lastAddSlugRef = useRef<string | null>(null);
  const restoreAddTriggerFocusRef = useRef(false);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const shouldScrollErrorRef = useRef(false);
  const itemsRef = useRef<QuotaStateItem[]>(liveQuotas ?? []);
  const pollTimersRef = useRef<number[]>([]);
  const removeMemberConfirm = useKeyedConfirmArm(3500);
  const clearMarkConfirm = useKeyedConfirmArm(3500);

  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const preferredOnlineHostId = useMemo(
    () => activeHosts.find((h) => h.online)?.id ?? activeHosts[0]?.id,
    [activeHosts],
  );

  const channelById = useMemo(
    () => new Map(modelChannels.map((ch) => [ch.id, ch])),
    [modelChannels],
  );
  const enabledChannels = useMemo(
    () => modelChannels.filter((ch) => ch.enabled),
    [modelChannels],
  );

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    return () => {
      for (const id of pollTimersRef.current) window.clearTimeout(id);
      pollTimersRef.current = [];
    };
  }, []);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    if (error && shouldScrollErrorRef.current && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      shouldScrollErrorRef.current = false;
    }
  }, [error]);

  // Sync live WebSocket quota updates from App without waiting for manual reload (including empty resets)
  useEffect(() => {
    if (liveQuotas !== undefined) {
      setItems(liveQuotas);
    }
  }, [liveQuotas]);

  useEffect(() => {
    if (addingSlug !== null) return;
    if (!restoreAddTriggerFocusRef.current) return;
    restoreAddTriggerFocusRef.current = false;
    const trigger = addTriggerRef.current;
    lastAddSlugRef.current = null;
    if (trigger && trigger.isConnected && !trigger.disabled) {
      trigger.focus();
    }
  }, [addingSlug]);

  useEffect(() => {
    if (!addingSlug) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (
        document.querySelector(
          '.cc-studio-select-menu, .cc-disabled-touch-tip, .v4-quota-info-popover',
        )
      ) {
        return;
      }
      if (!isInlineAddBoxTopmost(addBoxRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      if (savingGroupSlug === addingSlug) return;
      restoreAddTriggerFocusRef.current = true;
      setAddingSlug(null);
      setAddInlineError(null);
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [addingSlug, savingGroupSlug]);

  function snapshotQuotaTimestamps(list: QuotaStateItem[]): string {
    return list
      .map((q) => {
        const sampled =
          typeof q.detail?.sampledAt === 'string' && q.detail.sampledAt.trim()
            ? q.detail.sampledAt
            : q.updatedAt;
        return `${q.id}:${sampled}:${q.usedPercent ?? ''}:${q.status}`;
      })
      .sort()
      .join('|');
  }

  async function load(opts?: { silentScroll?: boolean; initial?: boolean }): Promise<QuotaStateItem[] | null> {
    if (opts?.initial) {
      if (liveQuotas === undefined && itemsRef.current.length === 0) {
        setInitialLoading(true);
      }
      setLoadFailed(false);
      setGroupsLoading(true);
      setGroupsError(null);
    }
    try {
      const res = await quotasApi.get();
      setItems(res.items);
      itemsRef.current = res.items;
      setGroups(res.groups);
      setError(null);
      setGroupsError(null);
      setLoadFailed(false);
      return res.items;
    } catch (err) {
      const errMsg = formatUiError(err, '加载额度失败');
      if (!opts?.silentScroll) {
        shouldScrollErrorRef.current = true;
      }
      if (opts?.initial) {
        setLoadFailed(true);
      }
      setGroupsError(errMsg);
      setError(errMsg);
      return null;
    } finally {
      if (opts?.initial) {
        setInitialLoading(false);
        setGroupsLoading(false);
      }
    }
  }

  useEffect(() => {
    void load({ initial: true, silentScroll: true });
  }, []);

  async function handleRefresh(): Promise<{ ok: boolean; polledHosts: number; message?: string }> {
    setBusy(true);
    setError(null);
    setNotice(null);
    setWarnNotice(null);
    for (const id of pollTimersRef.current) window.clearTimeout(id);
    pollTimersRef.current = [];
    const baselineSig = snapshotQuotaTimestamps(itemsRef.current);
    try {
      const res = await quotasApi.refresh();
      if (res.polledHosts <= 0) {
        const msg = '当前没有在线宿主机，请先确保宿主机在线后再刷新实时额度';
        setWarnNotice(msg);
        onToast?.(msg);
        setAwaitingReport(false);
        return { ok: false, polledHosts: 0, message: msg };
      }
      const msg = `已向 ${res.polledHosts} 台在线主机发起实时额度采集，正在等待宿主机上报…`;
      setNotice(msg);
      onToast?.(`已向 ${res.polledHosts} 台在线主机发起额度采集`);
      setAwaitingReport(true);
      void load({ silentScroll: true });
      // Windows codex.cmd app-server can take 5-9s to respond; follow up twice
      pollTimersRef.current = [
        window.setTimeout(() => void load({ silentScroll: true }), 2000),
        window.setTimeout(() => {
          void load({ silentScroll: true })
            .then((latest) => {
              if (!latest) return;
              const afterSig = snapshotQuotaTimestamps(latest);
              if (afterSig === baselineSig) {
                setNotice(null);
                setWarnNotice('已向宿主机发起采集，但 7 秒内暂未收到新的额度快照（可能 CLI 未登录或采集耗时较长，可稍后重试）');
              } else {
                setNotice('宿主机已上报最新额度快照');
              }
            })
            .finally(() => setAwaitingReport(false));
        }, 7000),
      ];
      return { ok: true, polledHosts: res.polledHosts, message: msg };
    } catch (err) {
      setAwaitingReport(false);
      const errMsg = formatUiError(err, '刷新额度失败');
      shouldScrollErrorRef.current = true;
      setError(errMsg);
      return { ok: false, polledHosts: 0, message: errMsg };
    } finally {
      setBusy(false);
    }
  }

  const equivGroups = groups.filter((g) => g.slug !== 'default-fallback');
  const fallbackGroup = groups.find((g) => g.slug === 'default-fallback');

  async function saveGroupMembers(
    slug: string,
    nextMembers: ModelGroupItem['members'],
    msg: string,
  ): Promise<boolean> {
    if (savingGroupSlug === slug) return false;
    setSavingGroupSlug(slug);
    setError(null);
    setNotice(null);
    setWarnNotice(null);
    setGroups((prev) => prev.map((g) => (g.slug === slug ? { ...g, members: nextMembers } : g)));
    try {
      await quotasApi.updateGroup(slug, nextMembers);
      setNotice(msg);
      onToast?.(msg);
      return true;
    } catch (err) {
      shouldScrollErrorRef.current = true;
      setError(`保存模型组失败，已恢复为云端原配置：${formatUiError(err, '请重试')}`);
      await load({ silentScroll: true });
      return false;
    } finally {
      setSavingGroupSlug((cur) => (cur === slug ? null : cur));
    }
  }

  async function reorderFallback(fromIdx: number, toIdx: number) {
    if (!fallbackGroup || savingGroupSlug === 'default-fallback') return;
    if (fromIdx === toIdx || toIdx < 0 || toIdx >= fallbackGroup.members.length) return;
    const next = [...fallbackGroup.members];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await saveGroupMembers('default-fallback', next, '已保存默认备选链排序');
  }

  function resolveCatalogForTarget(targetKey: string, modelHint?: string) {
    if (targetKey.startsWith('channel:')) {
      const ch = channelById.get(targetKey.slice('channel:'.length));
      return resolveChannelModels(ch, modelHint, modelCatalogs, preferredOnlineHostId);
    }
    const h = (targetKey.replace(/^builtin:/, '') || 'codex') as HarnessKind;
    return resolveHarnessModels(modelCatalogs, preferredOnlineHostId, h, modelHint);
  }

  function handleSelectAddTarget(nextKey: string) {
    setAddTargetKey(nextKey);
    setAddInlineError(null);
    const cat = resolveCatalogForTarget(nextKey);
    const nextModel = cat.defaultModel;
    setAddModel(nextModel);
    const efforts = cat.effortsForModel(nextModel);
    const defEff = cat.defaultEffort || efforts[0] || 'high';
    setAddEffort(efforts.includes(defEff) ? defEff : (efforts[0] || 'high'));
  }

  async function handleAddMember(group: ModelGroupItem) {
    const cleanModel = addModel.trim();
    if (!cleanModel) {
      setAddInlineError('请输入或选择模型 ID');
      return;
    }
    setAddInlineError(null);
    let nextMember: ModelGroupItem['members'][number];
    if (addTargetKey.startsWith('channel:')) {
      const cid = addTargetKey.slice('channel:'.length);
      const ch = channelById.get(cid);
      if (!ch) {
        setAddInlineError('所选自定义渠道不存在，请重新选择');
        return;
      }
      nextMember = {
        harness: ch.carrierHarness,
        channelId: ch.id,
        model: cleanModel,
        effort: addEffort || 'high',
      };
    } else {
      const h = (addTargetKey.replace(/^builtin:/, '') || 'codex') as HarnessKind;
      nextMember = {
        harness: h,
        channelId: null,
        model: cleanModel,
        effort: addEffort || 'high',
      };
    }
    const exists = group.members.some(
      (m) =>
        m.harness === nextMember.harness &&
        (m.channelId ?? null) === (nextMember.channelId ?? null) &&
        m.model === nextMember.model,
    );
    if (exists) {
      setAddInlineError(`「${cleanModel}」已在「${group.name}」中，请选择其他模型或渠道`);
      return;
    }
    const ok = await saveGroupMembers(
      group.slug,
      [...group.members, nextMember],
      `已向「${group.name}」添加成员`,
    );
    if (ok) {
      restoreAddTriggerFocusRef.current = true;
      setAddingSlug(null);
      setAddInlineError(null);
    } else {
      setAddInlineError('添加失败，请检查网络或配置后重试');
    }
  }

  function renderAddMemberBox(group: ModelGroupItem) {
    if (addingSlug !== group.slug) {
      return (
        <div style={{ padding: '8px 16px', borderTop: '1px solid var(--hair)' }}>
          <button
            ref={(el) => {
              if (el && lastAddSlugRef.current === group.slug) {
                addTriggerRef.current = el;
              }
            }}
            type="button"
            className="cc-set-act-btn"
            disabled={savingGroupSlug === group.slug}
            onClick={(e) => {
              lastAddSlugRef.current = group.slug;
              addTriggerRef.current = e.currentTarget;
              setAddingSlug(group.slug);
              setAddInlineError(null);
              handleSelectAddTarget(enabledChannels[0] ? `channel:${enabledChannels[0].id}` : 'builtin:codex');
            }}
          >
            + 添加成员<span className="cc-sr-only">（内置 CLI / 自定义渠道）</span>
          </button>
        </div>
      );
    }

    const activeAddCatalog = resolveCatalogForTarget(addTargetKey, addModel);
    const effortList = activeAddCatalog.effortsForModel(addModel);
    const normalizedEfforts =
      effortList.length > 0
        ? effortList.includes(addEffort)
          ? effortList
          : [addEffort, ...effortList].filter(Boolean)
        : ['low', 'medium', 'high', 'xhigh'];
    const effectiveEffortVal = normalizedEfforts.includes(addEffort)
      ? addEffort
      : normalizedEfforts[0]!;

    return (
      <div
        ref={addBoxRef}
        data-escape-trap="true"
        className="cc-set-inline-add-box"
      >
        <div className="cc-quota-add-grid">
          <StudioSelect
            ariaLabel="选择执行器或自定义渠道"
            value={addTargetKey}
            onChange={handleSelectAddTarget}
            options={[
              { value: 'builtin:codex', label: 'Codex (官方订阅)' },
              { value: 'builtin:claude', label: 'Claude Code (官方订阅)' },
              { value: 'builtin:droid', label: 'Factory Droid (官方订阅)' },
              { value: 'builtin:antigravity', label: 'Antigravity' },
              { value: 'builtin:dsh', label: 'DeepSeek (dsh)' },
              ...enabledChannels.map((ch) => ({
                value: `channel:${ch.id}`,
                label: `${ch.name} (${ch.carrierHarness})`,
              })),
            ]}
          />

          <input
            className="cc-input mono"
            aria-label={`为「${group.name}」输入或选择模型 ID`}
            list={`quota-models-${group.slug}`}
            value={addModel}
            onChange={(e) => {
              const nextVal = e.target.value;
              setAddModel(nextVal);
              if (addInlineError) setAddInlineError(null);
              const nextEffs = activeAddCatalog.effortsForModel(nextVal);
              if (nextEffs.length > 0 && !nextEffs.includes(addEffort)) {
                setAddEffort(nextEffs[nextEffs.length - 1] ?? nextEffs[0]!);
              }
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleAddMember(group);
              }
            }}
            placeholder="输入或选择模型 ID"
          />
          <datalist id={`quota-models-${group.slug}`}>
            {activeAddCatalog.models.map((m) => (
              <option key={m.id} value={m.id} />
            ))}
          </datalist>

          <StudioSelect
            ariaLabel="推理强度"
            value={effectiveEffortVal}
            onChange={setAddEffort}
            options={normalizedEfforts.map((eff) => ({
              value: eff,
              label: EFFORT_LABELS[eff] ?? eff,
            }))}
          />
        </div>
        {addInlineError && (
          <div style={{ fontSize: 12, color: 'var(--signal-alert)' }} role="alert">
            {addInlineError}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={savingGroupSlug === group.slug}
            onClick={() => {
              restoreAddTriggerFocusRef.current = true;
              setAddingSlug(null);
              setAddInlineError(null);
            }}
          >
            取消
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={!addModel.trim() || savingGroupSlug === group.slug}
            onClick={() => void handleAddMember(group)}
          >
            {savingGroupSlug === group.slug ? '保存中…' : '确认添加'}
          </Button>
        </div>
      </div>
    );
  }

  const visibleHosts =
    hostFilterId === 'all'
      ? activeHosts
      : activeHosts.filter((h) => h.id === hostFilterId);

  return (
    <div className="cc-set-section-stack" style={{ maxWidth: 1120 }}>
      {embedded ? (
        <div className="cc-set-section-head">
          <div>
            <h3 className="cc-set-section-title">宿主机实时额度</h3>
            <span className="cc-set-section-sub">
              {awaitingReport
                ? '已向宿主机发起实时采集，正在等待上报结果…'
                : '主动窗口采集与被动限流感知 · 支持跨引擎等价切换'}
            </span>
          </div>
          <div className="cc-set-toolbar-actions">
            {onOpenSubscriptionBoard && (
              <Button type="button" size="sm" variant="ghost" onClick={onOpenSubscriptionBoard}>
                <ZapIcon size={12} />{' '}
                <span>
                  <span className="cc-sr-only">5h / 周</span>订阅看板
                </span>
              </Button>
            )}
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={handleRefresh}>
              <RefreshIcon size={14} className={busy || awaitingReport ? 'v3-spin-icon' : ''} />{' '}
              {busy ? (
                '发起采集中…'
              ) : awaitingReport ? (
                '等待上报…'
              ) : (
                <span>
                  <span className="cc-sr-only">立即</span>刷新额度
                </span>
              )}
            </Button>
          </div>
        </div>
      ) : (
        <div className="cc-set-section-head">
          <div style={{ minWidth: 0, flex: '1 1 220px' }}>
            <h1 style={{ margin: 0, fontSize: 16, color: 'var(--text-1)' }}>执行器额度与切换策略</h1>
            <p className="cc-set-section-sub" style={{ margin: '2px 0 0' }}>
              主动窗口额度采集 + 多平台被动限流感知，支持跨引擎等价模型组无损互通与拖拽重排备选链
            </p>
          </div>
          <div className="cc-set-toolbar-actions">
            {onOpenSubscriptionBoard && (
              <Button type="button" size="sm" variant="ghost" onClick={onOpenSubscriptionBoard}>
                <ZapIcon size={12} /> 打开 5h / 周订阅看板
              </Button>
            )}
            <Button type="button" variant="primary" size="sm" disabled={busy} onClick={handleRefresh}>
              <RefreshIcon size={14} className={busy || awaitingReport ? 'v3-spin-icon' : ''} />{' '}
              {busy ? '发起采集中…' : awaitingReport ? '等待上报…' : '立即刷新额度'}
            </Button>
          </div>
        </div>
      )}

      {error && (
        <div ref={errorBannerRef}>
          <Banner
            tone="error"
            onDismiss={() => setError(null)}
            action={
              items.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => void load({ initial: groups.length === 0 })}
                >
                  重试
                </Button>
              ) : undefined
            }
          >
            {error}
          </Banner>
        </div>
      )}
      {warnNotice && (
        <Banner tone="amber" onDismiss={() => setWarnNotice(null)}>
          {warnNotice}
        </Banner>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

      {initialLoading ? (
        <StatePanel
          variant="loading"
          compact
          title="正在加载额度与切换策略…"
          description="同步各宿主机实时额度与跨引擎等价模型组…"
        />
      ) : loadFailed && items.length === 0 && groups.length === 0 ? (
        <StatePanel
          variant="error"
          title="加载额度配置失败"
          description={error || '网络异常或服务暂不可用，请稍后重试。'}
          actionLabel="重试加载"
          onAction={() => void load({ initial: true })}
        />
      ) : (
      <div className="cc-set-quotas-stack">
        {/* Tier 1: Host Quotas (Plan A full-width collapsible host sections, zero nested borders) */}
        <div className="cc-set-section-stack">
          {activeHosts.length > 1 && (
            <div className="cc-set-filter-pills" role="group" aria-label="按宿主机筛选额度">
              <button
                type="button"
                className={`cc-set-pill-btn${hostFilterId === 'all' ? ' is-active' : ''}`}
                aria-pressed={hostFilterId === 'all'}
                onClick={() => setHostFilterId('all')}
              >
                全部主机 ({activeHosts.length})
              </button>
              {activeHosts.slice(0, 5).map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className={`cc-set-pill-btn${hostFilterId === h.id ? ' is-active' : ''}`}
                  aria-pressed={hostFilterId === h.id}
                  onClick={() => setHostFilterId(h.id)}
                >
                  {h.name.length > 14 ? `${h.name.slice(0, 13)}…` : h.name}
                </button>
              ))}
            </div>
          )}

          {activeHosts.length === 0 ? (
            <StatePanel
              compact
              variant="empty"
              title="暂无已配对主机"
              description="配对主机后将自动上报各引擎额度状态。"
              actionLabel={onNavigateHosts ? '前往配对宿主机' : undefined}
              onAction={onNavigateHosts}
            />
          ) : (
            visibleHosts.map((h) => {
              const allHostQuotas = items.filter((q) => q.hostId === h.id);
              const showAllHostQ = Boolean(expandedHostQuotas[h.id]);
              const hostQuotas = showAllHostQ ? allHostQuotas : allHostQuotas.slice(0, 8);
              const hiddenQCount = allHostQuotas.length - hostQuotas.length;
              const isHostOpen = !collapsedHostIds[h.id];
              return (
                <section key={h.id} className="cc-set-dir-surface">
                  <button
                    type="button"
                    className={`cc-set-host-toggle${isHostOpen ? '' : ' is-collapsed'}`}
                    aria-expanded={isHostOpen}
                    onClick={() =>
                      setCollapsedHostIds((prev) => ({ ...prev, [h.id]: !prev[h.id] }))
                    }
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                      <span className={`cc-set-sig ${h.online ? 'is-ok' : 'is-soft'}`} aria-hidden="true">●</span>
                      <strong style={{ fontSize: 14, color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                        {h.name}
                      </strong>
                      <span className="cc-set-dir-meta-num mono">
                        {h.os}/{h.arch} · {allHostQuotas.length} 项
                      </span>
                    </span>
                    <span className={`cc-set-status-word ${h.online ? 'is-ok' : 'is-soft'}`}>
                      {h.online ? '在线' : '离线'}
                    </span>
                  </button>

                  {isHostOpen && (hostQuotas.length === 0 ? (
                    <div className="cc-set-quota-row">
                      <div className="cc-set-quota-row-top">
                        <span className="cc-set-dir-meta">
                          暂无额度快照（采集后或运行一次任务后自动更新）。
                        </span>
                        {h.online && (
                          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={handleRefresh}>
                            <RefreshIcon size={12} className={busy ? 'v3-spin-icon' : ''} /> 立即采集
                          </Button>
                        )}
                      </div>
                    </div>
                  ) : (
                    <>
                      {hostQuotas.map((q) => {
                        const disp = resolveQuotaDisplay(q, nowMs);
                        const primaryExhausted =
                          disp.remainingPct !== null ? disp.remainingPct <= 0 : disp.exhausted;
                        const primaryWarning =
                          !primaryExhausted &&
                          ((disp.remainingPct !== null && disp.remainingPct <= 20) ||
                            (disp.weeklyRemainingPct === null && disp.warning));
                        const primaryBarPct =
                          disp.weeklyRemainingPct !== null
                            ? disp.remainingPct
                            : disp.remainingPct !== null
                              ? disp.barFillPct
                              : null;
                        const statusTone = primaryExhausted
                          ? 'is-alert'
                          : primaryWarning
                            ? 'is-warn'
                            : 'is-ok';
                        const sampleInfo = disp.sampledAtIso
                          ? formatQuotaSampleTime(disp.sampledAtIso, nowMs)
                          : null;
                        const targetLabel = q.modelKey.startsWith('channel:')
                          ? `自定义渠道 · ${channelById.get(q.modelKey.slice('channel:'.length))?.name ?? q.modelKey.slice('channel:'.length)}`
                          : disp.displayTargetLabel;
                        return (
                          <div key={q.id} className="cc-set-quota-row">
                            <div className="cc-set-quota-row-top">
                              <div className="cc-set-quota-target">
                                <span className="cc-set-dir-identity">
                                  {SETTINGS_HARNESS_LABELS[q.harness] ?? q.harness}
                                </span>
                                <span className="cc-set-quota-name">{targetLabel}</span>
                                {q.harness === 'codex' && !q.modelKey.startsWith('channel:') && (
                                  <CodexQuotaInfoButton
                                    disp={disp}
                                    hostName={h.name}
                                    hostVersion={h.version}
                                    hostCapabilities={h.capabilities}
                                    onRefresh={handleRefresh}
                                    refreshing={busy || awaitingReport}
                                  />
                                )}
                              </div>
                              <div className="cc-set-quota-metric">
                                <span className={`cc-set-status-word ${statusTone} mono`}>
                                  {disp.windowLabel} ·{' '}
                                  {primaryExhausted
                                    ? '已耗尽'
                                    : disp.remainingPct !== null
                                      ? `剩余 ${disp.remainingPct}%（已用 ${disp.usedPct}%）`
                                      : q.status}
                                </span>
                                {(q.source === 'passive_event' || q.source === 'soft_budget') && disp.exhausted && (
                                  <button
                                    type="button"
                                    className={`cc-set-act-btn${clearMarkConfirm.armedKey === q.id ? ' v3-inline-confirm-danger is-armed' : ''}`}
                                    disabled={clearingId === q.id}
                                    title="清除被动限流或软预算锁定标记（需二次点击确认）"
                                    onClick={() =>
                                      clearMarkConfirm.trigger(q.id, async () => {
                                        setClearingId(q.id);
                                        setError(null);
                                        try {
                                          await quotasApi.deleteState(q.id);
                                          const msg = `已清除 ${q.modelKey || q.harness} 的限流状态`;
                                          setNotice(msg);
                                          onToast?.(msg);
                                          await load({ silentScroll: true });
                                        } catch (err) {
                                          shouldScrollErrorRef.current = true;
                                          setError(formatUiError(err, '清除限流状态失败'));
                                        } finally {
                                          setClearingId((cur) => (cur === q.id ? null : cur));
                                        }
                                      })
                                    }
                                  >
                                    {clearingId === q.id
                                      ? '清除中…'
                                      : clearMarkConfirm.armedKey === q.id
                                        ? '确认清除？'
                                        : '清除标记'}
                                  </button>
                                )}
                              </div>
                            </div>
                            <div
                              role="progressbar"
                              aria-label={`${disp.displayTargetLabel} ${disp.windowLabel}剩余额度`}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={primaryExhausted ? 0 : (primaryBarPct ?? undefined)}
                              className="cc-set-meter-track"
                            >
                              {!primaryExhausted && primaryBarPct !== null && (
                                <div
                                  className={`cc-set-meter-fill ${primaryWarning ? 'is-warn' : ''}`}
                                  style={{
                                    width: `${Math.min(100, Math.max(primaryBarPct, 2))}%`,
                                  }}
                                />
                              )}
                            </div>
                            {disp.weeklyRemainingPct !== null && (
                              <div className="v3-quota-window-row mono">
                                <span>
                                  周配额 {disp.weeklyRemainingPct <= 0 ? '已耗尽' : `剩余 ${disp.weeklyRemainingPct}%（已用 ${disp.weeklyUsedPct}%）`}
                                </span>
                                <div
                                  role="progressbar"
                                  aria-label="周配额剩余比例"
                                  aria-valuemin={0}
                                  aria-valuemax={100}
                                  aria-valuenow={Math.max(0, disp.weeklyRemainingPct)}
                                  className="v3-quota-mini-bar"
                                >
                                  {disp.weeklyRemainingPct > 0 && (
                                    <div
                                      style={{
                                        width: `${Math.min(100, Math.max(2, disp.weeklyRemainingPct))}%`,
                                        background:
                                          disp.weeklyRemainingPct <= 20
                                            ? 'var(--signal-ask)'
                                            : 'var(--signal-live)',
                                      }}
                                    />
                                  )}
                                </div>
                                {disp.weeklyResetText && (
                                  <span>
                                    {disp.weeklyResetText === '即将重置'
                                      ? '即将重置'
                                      : `${disp.weeklyResetText} 后重置`}
                                  </span>
                                )}
                              </div>
                            )}
                            <div className="cc-set-dir-meta mono">
                              <span>{disp.sourceLabel}</span>
                              {disp.resetText && (
                                <span>
                                  {disp.resetText === '即将重置'
                                    ? '· 即将重置'
                                    : `· ${disp.resetText} 后重置`}
                                </span>
                              )}
                              {sampleInfo && (
                                <span
                                  style={sampleInfo.isStale ? { color: 'var(--signal-ask)' } : undefined}
                                  title={
                                    sampleInfo.isStale
                                      ? '该额度快照已超过 1 小时未刷新，可点击右上角「刷新额度」获取最新状态'
                                      : undefined
                                  }
                                >
                                  · {sampleInfo.text}
                                  {sampleInfo.isStale ? '（已过时）' : ''}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                      {hiddenQCount > 0 && (
                        <div className="cc-set-pager" style={{ paddingBottom: 8 }}>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              setExpandedHostQuotas((prev) => ({ ...prev, [h.id]: true }))
                            }
                          >
                            展开其余 {hiddenQCount} 项额度
                          </Button>
                        </div>
                      )}
                    </>
                  ))}
                </section>
              );
            })
          )}
        </div>

        {/* Tier 2: Equivalence Groups & Default Fallback Chain (Full-width stacked, zero badge overflow) */}
        <div className="cc-set-section-stack">
          <div className="cc-set-section-head">
            <h3 className="cc-set-section-title">等价切换组与备选链</h3>
            <span className="cc-set-section-sub">
              同档限流无损互通 · 备选链支持拖拽或上下移排序
            </span>
          </div>

          {groupsLoading && groups.length === 0 ? (
            <StatePanel
              variant="loading"
              compact
              title="正在加载等价模型组与备选链…"
              description="同步跨引擎等价切换组与默认限流兜底顺序…"
            />
          ) : groupsError && groups.length === 0 ? (
            <StatePanel
              variant="error"
              compact
              title="加载等价模型组失败"
              description={groupsError}
              actionLabel="重试加载"
              onAction={() => void load({ initial: true })}
            />
          ) : groups.length === 0 ? (
            <StatePanel
              variant="empty"
              compact
              title="暂无跨引擎等价模型组"
              description="尚未同步到等价模型组与默认备选链，可点击重新加载获取云端默认策略。"
              actionLabel="重新加载"
              onAction={() => void load({ initial: true })}
            />
          ) : null}

          {equivGroups.map((group) => {
            const isGroupOpen = !collapsedGroupSlugs[group.slug];
            return (
            <section key={group.slug} className="cc-set-dir-surface">
              <button
                type="button"
                className={`cc-set-host-toggle${isGroupOpen ? '' : ' is-collapsed'}`}
                aria-expanded={isGroupOpen}
                onClick={() =>
                  setCollapsedGroupSlugs((prev) => ({ ...prev, [group.slug]: !prev[group.slug] }))
                }
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 14, color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                    {group.name}
                  </strong>
                  <span className="cc-set-dir-meta-num mono">{group.members.length} 成员</span>
                </span>
                <span className="cc-set-dir-meta-num mono">
                  {savingGroupSlug === group.slug ? '保存中…' : isGroupOpen ? '收起' : '展开'}
                </span>
              </button>
              {isGroupOpen && (
                <>
              <div>
                {group.members.map((m, i) => {
                  const ch = m.channelId ? channelById.get(m.channelId) : undefined;
                  const chMissing = Boolean(m.channelId && !ch);
                  const chDisabled = Boolean(ch && !ch.enabled);
                  const rmKey = `${group.slug}:${i}`;
                  const rmArmed = removeMemberConfirm.armedKey === rmKey;
                  return (
                    <div
                      key={`${group.slug}-${m.channelId ?? m.harness}-${m.model}-${i}`}
                      className="cc-set-member-row"
                    >
                      <div className="cc-set-member-info">
                        <span className="cc-set-dir-meta-num mono">
                          {String(i + 1).padStart(2, '0')}
                        </span>
                        <span className="cc-set-dir-identity">
                          {SETTINGS_HARNESS_LABELS[m.harness] ?? m.harness}
                        </span>
                        <span className="cc-set-member-model mono">{m.model}</span>
                        {m.channelId && (
                          <span
                            className={`cc-set-member-tag${chMissing ? ' is-alert' : chDisabled ? ' is-warn' : ''}`}
                            title={ch ? ch.name : `已删除渠道 (${m.channelId})`}
                          >
                            {ch ? `${ch.name}${chDisabled ? '（已停用）' : ''}` : `已删除渠道 (${m.channelId.slice(0, 8)})`}
                          </span>
                        )}
                        {chMissing && (
                          <span style={{ fontSize: 11.5, color: 'var(--signal-alert)' }}>
                            建议移除并重新绑定可用渠道
                          </span>
                        )}
                      </div>
                      <div className="cc-set-row-actions">
                        <span className="cc-set-dir-meta-num mono">{m.effort}</span>
                        {group.members.length > 1 ? (
                          <Button
                            type="button"
                            size="sm"
                            className={`cc-quota-member-act-btn${rmArmed ? ' is-armed' : ''}`}
                            variant={rmArmed ? 'danger' : 'ghost'}
                            disabled={savingGroupSlug === group.slug}
                            aria-label={rmArmed ? `确认移除 ${m.model}` : `移除 ${m.model}`}
                            onClick={() =>
                              removeMemberConfirm.trigger(rmKey, () => {
                                void saveGroupMembers(
                                  group.slug,
                                  group.members.filter((_, idx) => idx !== i),
                                  `已从「${group.name}」移除成员`,
                                );
                              })
                            }
                          >
                            {rmArmed ? '确认删？' : '×'}
                          </Button>
                        ) : (
                          <span style={{ fontSize: 11.5, color: 'var(--text-3)' }} title="等价组至少保留 1 个成员，先添加新成员后再移除">
                            保底成员
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {group.members.length <= 1 && (
                <div style={{ padding: '6px 16px' }}>
                  <FieldHint>等价组至少需保留 1 个成员，添加其他成员后即可移除当前成员。</FieldHint>
                </div>
              )}
              {renderAddMemberBox(group)}
                </>
              )}
            </section>
            );
          })}

          {fallbackGroup && (() => {
            const isFallbackOpen = !collapsedGroupSlugs[fallbackGroup.slug];
            return (
            <section className="cc-set-dir-surface">
              <button
                type="button"
                className={`cc-set-host-toggle${isFallbackOpen ? '' : ' is-collapsed'}`}
                aria-expanded={isFallbackOpen}
                onClick={() =>
                  setCollapsedGroupSlugs((prev) => ({
                    ...prev,
                    [fallbackGroup.slug]: !prev[fallbackGroup.slug],
                  }))
                }
              >
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: 14, color: 'var(--text-1)', overflowWrap: 'anywhere' }}>
                    {fallbackGroup.name}
                  </strong>
                  <span className="cc-set-dir-meta-num mono">{fallbackGroup.members.length} 项顺序</span>
                </span>
                <span className="cc-set-dir-meta-num mono">
                  {savingGroupSlug === 'default-fallback' ? '保存中…' : isFallbackOpen ? '收起' : '展开'}
                </span>
              </button>
              {isFallbackOpen && (
                <>
              <div role="list">
                {fallbackGroup.members.map((m, i) => {
                  const ch = m.channelId ? channelById.get(m.channelId) : undefined;
                  const chMissing = Boolean(m.channelId && !ch);
                  const chDisabled = Boolean(ch && !ch.enabled);
                  const rmKey = `default-fallback:${i}`;
                  const rmArmed = removeMemberConfirm.armedKey === rmKey;
                  const isDragging = dragIdx === i;
                  const isDropTarget = dragOverIdx === i && dragIdx !== null && dragIdx !== i;
                  return (
                    <div
                      key={`${m.channelId ?? m.harness}-${m.model}-${i}`}
                      role="listitem"
                      draggable={!isMobileTouch && savingGroupSlug !== 'default-fallback'}
                      onDragStart={() => {
                        if (!isMobileTouch) setDragIdx(i);
                      }}
                      onDragEnter={() => {
                        if (!isMobileTouch && dragIdx !== null) setDragOverIdx(i);
                      }}
                      onDragOver={(e) => {
                        if (!isMobileTouch) {
                          e.preventDefault();
                          if (dragOverIdx !== i) setDragOverIdx(i);
                        }
                      }}
                      onDrop={() => {
                        if (!isMobileTouch && dragIdx !== null) {
                          void reorderFallback(dragIdx, i);
                          setDragIdx(null);
                          setDragOverIdx(null);
                        }
                      }}
                      onDragEnd={() => {
                        setDragIdx(null);
                        setDragOverIdx(null);
                      }}
                      className={`cc-set-member-row${isDropTarget ? ' is-drop-target' : ''}${isDragging ? ' is-dragging' : ''}`}
                      style={{ cursor: isMobileTouch ? 'default' : 'grab' }}
                    >
                      <div className="cc-set-member-info">
                        <span className="cc-set-dir-meta-num mono">
                          {isMobileTouch
                            ? String(i + 1).padStart(2, '0')
                            : `⋮⋮ ${String(i + 1).padStart(2, '0')}`}
                        </span>
                        <span className="cc-set-dir-identity">
                          {SETTINGS_HARNESS_LABELS[m.harness] ?? m.harness}
                        </span>
                        <span className="cc-set-member-model mono">
                          {m.model} · {m.effort}
                        </span>
                        {m.channelId && (
                          <span
                            className={`cc-set-member-tag${chMissing ? ' is-alert' : chDisabled ? ' is-warn' : ''}`}
                            title={ch ? ch.name : `已删除渠道 (${m.channelId})`}
                          >
                            {ch ? `${ch.name}${chDisabled ? '（已停用）' : ''}` : `已删除渠道 (${m.channelId.slice(0, 8)})`}
                          </span>
                        )}
                      </div>
                      <div className="cc-set-row-actions">
                        <Button
                          type="button"
                          size="sm"
                          className="cc-quota-member-act-btn"
                          variant="ghost"
                          aria-label={`上移 ${m.model}`}
                          disabled={i === 0 || savingGroupSlug === 'default-fallback'}
                          onClick={() => void reorderFallback(i, i - 1)}
                        >
                          ↑
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          className="cc-quota-member-act-btn"
                          variant="ghost"
                          aria-label={`下移 ${m.model}`}
                          disabled={i === fallbackGroup.members.length - 1 || savingGroupSlug === 'default-fallback'}
                          onClick={() => void reorderFallback(i, i + 1)}
                        >
                          ↓
                        </Button>
                        {fallbackGroup.members.length > 1 && (
                          <Button
                            type="button"
                            size="sm"
                            className={`cc-quota-member-act-btn${rmArmed ? ' is-armed' : ''}`}
                            variant={rmArmed ? 'danger' : 'ghost'}
                            disabled={savingGroupSlug === 'default-fallback'}
                            aria-label={rmArmed ? `确认移除备选 ${m.model}` : `移除备选 ${m.model}`}
                            onClick={() =>
                              removeMemberConfirm.trigger(rmKey, async () => {
                                await saveGroupMembers(
                                  fallbackGroup.slug,
                                  fallbackGroup.members.filter((_, idx) => idx !== i),
                                  '已更新默认编码备选链',
                                );
                              })
                            }
                          >
                            {rmArmed ? '确认删？' : '×'}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {fallbackGroup.members.length <= 1 && (
                <div style={{ padding: '6px 16px' }}>
                  <FieldHint>默认备选链至少需保留 1 个成员，添加其他成员后即可移除当前成员。</FieldHint>
                </div>
              )}
              {renderAddMemberBox(fallbackGroup)}
                </>
              )}
            </section>
            );
          })()}
        </div>
      </div>
      )}
    </div>
  );
}
