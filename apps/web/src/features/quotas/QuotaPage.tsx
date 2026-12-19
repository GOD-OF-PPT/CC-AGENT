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
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, HarnessBadge, StatusDot, StudioSelect } from '../../components/ui/primitives';
import { useIsMobileTouch } from '../../lib/mobileTouch';
import {
  EFFORT_LABELS,
  EMERGENCY_BASELINES,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { CodexQuotaInfoButton } from './CodexQuotaInfoPopover';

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
  onToast,
}: {
  hosts: HostItem[];
  liveQuotas?: QuotaStateItem[];
  modelChannels?: ModelChannelItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  embedded?: boolean;
  onNavigateHosts?: () => void;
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
  const [busy, setBusy] = useState(false);
  const [awaitingReport, setAwaitingReport] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [warnNotice, setWarnNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const pollTimersRef = useRef<number[]>([]);
  const removeMemberConfirm = useKeyedConfirmArm(3500);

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
    if (error && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error]);

  // Sync live WebSocket quota updates from App without waiting for manual reload (including empty resets)
  useEffect(() => {
    if (liveQuotas !== undefined) {
      setItems(liveQuotas);
    }
  }, [liveQuotas]);

  async function load() {
    try {
      const res = await quotasApi.get();
      setItems(res.items);
      setGroups(res.groups);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载额度失败');
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleRefresh() {
    setBusy(true);
    setError(null);
    setNotice(null);
    setWarnNotice(null);
    for (const id of pollTimersRef.current) window.clearTimeout(id);
    pollTimersRef.current = [];
    try {
      const res = await quotasApi.refresh();
      if (res.polledHosts <= 0) {
        const msg = '当前没有在线宿主机，请先确保宿主机在线后再刷新实时额度';
        setWarnNotice(msg);
        onToast?.(msg);
        setAwaitingReport(false);
        return;
      }
      const msg = `已向 ${res.polledHosts} 台在线主机发起实时额度采集，正在等待宿主机上报…`;
      setNotice(msg);
      onToast?.(`已向 ${res.polledHosts} 台在线主机发起额度采集`);
      setAwaitingReport(true);
      void load();
      // Windows codex.cmd app-server can take 5-9s to respond; follow up twice
      pollTimersRef.current = [
        window.setTimeout(() => void load(), 2000),
        window.setTimeout(() => {
          void load().finally(() => setAwaitingReport(false));
        }, 7000),
      ];
    } catch (err) {
      setAwaitingReport(false);
      setError(err instanceof Error ? err.message : '刷新失败');
    } finally {
      setBusy(false);
    }
  }

  const equivGroups = groups.filter((g) => g.slug !== 'default-fallback');
  const fallbackGroup = groups.find((g) => g.slug === 'default-fallback');

  async function saveGroupMembers(slug: string, nextMembers: ModelGroupItem['members'], msg: string) {
    if (savingGroupSlug === slug) return;
    setSavingGroupSlug(slug);
    setError(null);
    setWarnNotice(null);
    setGroups((prev) => prev.map((g) => (g.slug === slug ? { ...g, members: nextMembers } : g)));
    try {
      await quotasApi.updateGroup(slug, nextMembers);
      setNotice(msg);
      onToast?.(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存模型组失败');
      await load();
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
      return resolveChannelModels(ch, modelHint);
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
    setAddingSlug(null);
    await saveGroupMembers(group.slug, [...group.members, nextMember], `已向「${group.name}」添加成员`);
  }

  function renderAddMemberBox(group: ModelGroupItem) {
    if (addingSlug !== group.slug) {
      return (
        <div style={{ marginTop: 6 }}>
          <button
            type="button"
            className="cc-mini-btn"
            disabled={savingGroupSlug === group.slug}
            onClick={() => {
              setAddingSlug(group.slug);
              setAddInlineError(null);
              handleSelectAddTarget(enabledChannels[0] ? `channel:${enabledChannels[0].id}` : 'builtin:codex');
            }}
          >
            + 添加成员（内置 CLI / 自定义渠道）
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
        style={{
          marginTop: 8,
          padding: 10,
          borderRadius: 8,
          background: 'var(--surface)',
          border: '1px solid var(--line)',
          display: 'grid',
          gap: 8,
        }}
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
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setAddingSlug(null);
                setAddInlineError(null);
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
          <div style={{ fontSize: 12, color: 'var(--red)' }} role="alert">
            {addInlineError}
          </div>
        )}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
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

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 1120 }}>
      {embedded ? (
        <div className="cc-embedded-action-bar">
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            {awaitingReport
              ? '已向宿主机发起实时采集，正在等待上报结果…'
              : '主动窗口额度采集 + 被动限流感知 · 支持跨引擎等价切换组与拖拽排序'}
          </span>
          <Button type="button" variant="primary" size="sm" disabled={busy} onClick={handleRefresh}>
            <RefreshIcon size={14} className={busy || awaitingReport ? 'v3-spin-icon' : ''} />{' '}
            {busy ? '发起采集中…' : awaitingReport ? '等待上报…' : '立即刷新额度'}
          </Button>
        </div>
      ) : (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
          <div style={{ minWidth: 0, flex: '1 1 220px' }}>
            <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>执行器额度与切换策略</h1>
            <p style={{ margin: '2px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
              主动窗口额度采集 + 多平台被动限流感知，支持跨引擎等价模型组无损互通与拖拽重排备选链
            </p>
          </div>
          <Button type="button" variant="primary" size="sm" disabled={busy} onClick={handleRefresh}>
            <RefreshIcon size={14} className={busy || awaitingReport ? 'v3-spin-icon' : ''} />{' '}
            {busy ? '发起采集中…' : awaitingReport ? '等待上报…' : '立即刷新额度'}
          </Button>
        </div>
      )}

      {error && (
        <div ref={errorBannerRef}>
          <Banner tone="error">{error}</Banner>
        </div>
      )}
      {warnNotice && <Banner tone="amber">{warnNotice}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      <div className="cc-settings-grid">
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, alignContent: 'start', minWidth: 0 }}>
          {activeHosts.length === 0 ? (
            <Card title="暂无已配对主机">
              <div style={{ display: 'grid', gap: 10 }}>
                <p style={{ margin: 0, color: 'var(--dim)', fontSize: 12.5 }}>
                  配对主机后将自动上报各 CLI 额度状态。
                </p>
                {onNavigateHosts && (
                  <div>
                    <Button type="button" size="sm" variant="primary" onClick={onNavigateHosts}>
                      前往配对宿主机
                    </Button>
                  </div>
                )}
              </div>
            </Card>
          ) : (
            activeHosts.map((h) => {
              const hostQuotas = items.filter((q) => q.hostId === h.id);
              return (
                <Card
                  key={h.id}
                  title={h.name}
                  subtitle={`${h.os}/${h.arch}`}
                  action={
                    <Badge tone={h.online ? 'green' : 'default'}>
                      <StatusDot status={h.online ? 'online' : 'offline'} />
                      {h.online ? '在线' : '离线'}
                    </Badge>
                  }
                >
                  {hostQuotas.length === 0 ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12, color: 'var(--dim)' }}>
                      <span>暂无额度快照（采集后或运行一次任务后自动更新）。</span>
                      {h.online && (
                        <Button type="button" size="sm" disabled={busy} onClick={handleRefresh}>
                          <RefreshIcon size={12} className={busy ? 'v3-spin-icon' : ''} /> 立即采集
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div style={{ display: 'grid', gap: 10 }}>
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
                        const color = primaryExhausted
                          ? 'var(--red)'
                          : primaryWarning
                            ? 'var(--amber)'
                            : 'var(--green)';
                        const sampleInfo = disp.sampledAtIso
                          ? formatQuotaSampleTime(disp.sampledAtIso, nowMs)
                          : null;
                        return (
                          <div
                            key={q.id}
                            style={{
                              padding: 10,
                              borderRadius: 8,
                              background: 'var(--well)',
                              border: `1px solid ${disp.exhausted ? 'var(--redline)' : disp.warning ? 'var(--amberline)' : 'var(--hair)'}`,
                              display: 'grid',
                              gap: 6,
                            }}
                          >
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <HarnessBadge kind={q.harness} />
                                <span style={{ fontSize: 12.5, fontWeight: 500, color: 'var(--ink)' }}>
                                  {q.modelKey.startsWith('channel:')
                                    ? `自定义渠道 · ${channelById.get(q.modelKey.slice('channel:'.length))?.name ?? q.modelKey.slice('channel:'.length)}`
                                    : disp.displayTargetLabel}
                                </span>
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
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', maxWidth: '100%' }}>
                                <Badge tone={primaryExhausted ? 'red' : primaryWarning ? 'amber' : 'green'}>
                                  {disp.windowLabel} ·{' '}
                                  {primaryExhausted
                                    ? '已耗尽'
                                    : disp.remainingPct !== null
                                      ? `剩余 ${disp.remainingPct}%（已用 ${disp.usedPct}%）`
                                      : q.status}
                                </Badge>
                                {(q.source === 'passive_event' || q.source === 'soft_budget') && disp.exhausted && (
                                  <button
                                    type="button"
                                    className="cc-mini-btn"
                                    title="清除被动限流或软预算锁定标记"
                                    onClick={async () => {
                                      setError(null);
                                      try {
                                        await quotasApi.deleteState(q.id);
                                        const msg = `已清除 ${q.modelKey || q.harness} 的限流状态`;
                                        setNotice(msg);
                                        onToast?.(msg);
                                        await load();
                                      } catch (err) {
                                        setError(err instanceof Error ? err.message : '清除失败');
                                      }
                                    }}
                                  >
                                    清除标记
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
                              style={{
                                height: 6,
                                borderRadius: 99,
                                background: primaryExhausted ? 'var(--redwash)' : 'var(--raised)',
                                border: primaryExhausted ? '1px solid var(--redline)' : 'none',
                                overflow: 'hidden',
                              }}
                            >
                              {!primaryExhausted && primaryBarPct !== null && (
                                <div
                                  style={{
                                    width: `${Math.min(100, Math.max(primaryBarPct, 2))}%`,
                                    height: '100%',
                                    background: color,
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
                                  style={
                                    disp.weeklyRemainingPct <= 0
                                      ? { background: 'var(--redwash)', border: '1px solid var(--redline)' }
                                      : undefined
                                  }
                                >
                                  {disp.weeklyRemainingPct > 0 && (
                                    <div
                                      style={{
                                        width: `${Math.min(100, Math.max(2, disp.weeklyRemainingPct))}%`,
                                        background:
                                          disp.weeklyRemainingPct <= 20
                                            ? 'var(--amber)'
                                            : 'var(--blue)',
                                      }}
                                    />
                                  )}
                                </div>
                                {disp.weeklyResetText && <span>重置 {disp.weeklyResetText}</span>}
                              </div>
                            )}
                            <div className="cc-quota-meta-line">
                              <span>{disp.sourceLabel}</span>
                              {disp.resetText && <span>· {disp.resetText} 后重置</span>}
                              {sampleInfo && (
                                <span
                                  className="mono"
                                  style={sampleInfo.isStale ? { color: 'var(--amber)' } : undefined}
                                >
                                  · {sampleInfo.text}
                                  {sampleInfo.isStale ? '（已过时）' : ''}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </Card>
              );
            })
          )}
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, alignContent: 'start', minWidth: 0 }}>
          {equivGroups.map((group) => (
            <Card
              key={group.slug}
              title={group.name}
              subtitle="同档模型限流时可一键无损跨平台切换（支持自定义渠道）"
            >
              <div style={{ display: 'grid', gap: 8 }}>
                {group.members.map((m, i) => {
                  const ch = m.channelId ? channelById.get(m.channelId) : undefined;
                  const chMissing = Boolean(m.channelId && !ch);
                  const chDisabled = Boolean(ch && !ch.enabled);
                  const rmKey = `${group.slug}:${i}`;
                  const rmArmed = removeMemberConfirm.armedKey === rmKey;
                  return (
                    <div
                      key={`${group.slug}-${m.channelId ?? m.harness}-${m.model}-${i}`}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--well)',
                        border: '1px solid var(--hair)',
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 160px' }}>
                        <span className="mono" style={{ color: 'var(--dim)' }}>
                          {String(i + 1).padStart(2, '0')}
                        </span>
                        <HarnessBadge kind={m.harness} />
                        {m.channelId && (
                          <Badge tone={chMissing ? 'red' : chDisabled ? 'amber' : 'purple'}>
                            {ch ? `${ch.name}${chDisabled ? '（已停用）' : ''}` : `已删除渠道 (${m.channelId.slice(0, 8)})`}
                          </Badge>
                        )}
                        <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{m.model}</code>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <Badge>{m.effort}</Badge>
                        {group.members.length > 1 && (
                          <Button
                            type="button"
                            size="sm"
                            variant={rmArmed ? 'danger' : 'ghost'}
                            disabled={savingGroupSlug === group.slug}
                            aria-label={rmArmed ? `确认移除 ${m.model}` : `移除 ${m.model}`}
                            onClick={() =>
                              removeMemberConfirm.trigger(rmKey, () =>
                                saveGroupMembers(
                                  group.slug,
                                  group.members.filter((_, idx) => idx !== i),
                                  `已从「${group.name}」移除成员`,
                                ),
                              )
                            }
                          >
                            {rmArmed ? '确认删？' : '×'}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
                {renderAddMemberBox(group)}
              </div>
            </Card>
          ))}

          {fallbackGroup && (
            <Card title={fallbackGroup.name} subtitle="支持拖拽排序、上/下移或加入自定义模型渠道作为限流兜底">
              <div role="list" style={{ display: 'grid', gap: 8 }}>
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
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--well)',
                        border: isDropTarget ? '1px dashed var(--accent)' : '1px solid var(--hair)',
                        opacity: isDragging ? 0.45 : 1,
                        cursor: isMobileTouch ? 'default' : 'grab',
                        minWidth: 0,
                        transition: 'opacity 120ms ease, border-color 120ms ease',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 160px' }}>
                        <span className="mono" style={{ color: 'var(--dim)' }}>
                          {isMobileTouch
                            ? String(i + 1).padStart(2, '0')
                            : `⋮⋮ ${String(i + 1).padStart(2, '0')}`}
                        </span>
                        <HarnessBadge kind={m.harness} />
                        {m.channelId && (
                          <Badge tone={chMissing ? 'red' : chDisabled ? 'amber' : 'purple'}>
                            {ch ? `${ch.name}${chDisabled ? '（已停用）' : ''}` : `已删除渠道 (${m.channelId.slice(0, 8)})`}
                          </Badge>
                        )}
                        <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{m.model} · {m.effort}</code>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <Button
                          type="button"
                          size="sm"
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
                            variant={rmArmed ? 'danger' : 'ghost'}
                            disabled={savingGroupSlug === 'default-fallback'}
                            aria-label={rmArmed ? `确认移除备选 ${m.model}` : `移除备选 ${m.model}`}
                            onClick={() =>
                              removeMemberConfirm.trigger(rmKey, () =>
                                saveGroupMembers(
                                  fallbackGroup.slug,
                                  fallbackGroup.members.filter((_, idx) => idx !== i),
                                  '已更新默认编码备选链',
                                ),
                              )
                            }
                          >
                            {rmArmed ? '确认删？' : '×'}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
                {renderAddMemberBox(fallbackGroup)}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
