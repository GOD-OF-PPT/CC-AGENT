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

export function QuotaPage({
  hosts,
  liveQuotas,
  modelChannels = [],
  modelCatalogs = [],
  embedded = false,
}: {
  hosts: HostItem[];
  liveQuotas?: QuotaStateItem[];
  modelChannels?: ModelChannelItem[];
  modelCatalogs?: StoredHarnessCatalogItem[];
  embedded?: boolean;
}) {
  const [items, setItems] = useState<QuotaStateItem[]>(() => liveQuotas ?? []);
  const isMobileTouch = useIsMobileTouch();
  const [groups, setGroups] = useState<ModelGroupItem[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [addingSlug, setAddingSlug] = useState<string | null>(null);
  const [addTargetKey, setAddTargetKey] = useState<string>('builtin:codex');
  const [addModel, setAddModel] = useState<string>(EMERGENCY_BASELINES.codex.model);
  const [addEffort, setAddEffort] = useState<string>('high');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollTimersRef = useRef<number[]>([]);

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

  // Sync live WebSocket quota updates from App without waiting for manual reload
  useEffect(() => {
    if (liveQuotas && liveQuotas.length > 0) {
      setItems(liveQuotas);
    }
  }, [liveQuotas]);

  async function load() {
    try {
      const res = await quotasApi.get();
      setItems(res.items);
      setGroups(res.groups);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载额度失败');
    }
  }

  useEffect(() => {
    void load();
  }, []);

  async function handleRefresh() {
    setBusy(true);
    setNotice(null);
    for (const id of pollTimersRef.current) window.clearTimeout(id);
    pollTimersRef.current = [];
    try {
      const res = await quotasApi.refresh();
      setNotice(`已向 ${res.polledHosts} 台在线主机发起实时额度采集`);
      void load();
      // Windows codex.cmd app-server can take 5-9s to respond; follow up twice
      pollTimersRef.current = [
        window.setTimeout(() => void load(), 2000),
        window.setTimeout(() => void load(), 7000),
      ];
    } catch (err) {
      setError(err instanceof Error ? err.message : '刷新失败');
    } finally {
      setBusy(false);
    }
  }

  const equivGroups = groups.filter((g) => g.slug !== 'default-fallback');
  const fallbackGroup = groups.find((g) => g.slug === 'default-fallback');

  async function saveGroupMembers(slug: string, nextMembers: ModelGroupItem['members'], msg: string) {
    setGroups((prev) => prev.map((g) => (g.slug === slug ? { ...g, members: nextMembers } : g)));
    try {
      await quotasApi.updateGroup(slug, nextMembers);
      setNotice(msg);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存模型组失败');
      await load();
    }
  }

  async function reorderFallback(fromIdx: number, toIdx: number) {
    if (!fallbackGroup || fromIdx === toIdx || toIdx < 0 || toIdx >= fallbackGroup.members.length) return;
    const next = [...fallbackGroup.members];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    await saveGroupMembers('default-fallback', next, '已保存默认备选链排序');
  }

  function handleSelectAddTarget(nextKey: string) {
    setAddTargetKey(nextKey);
    if (nextKey.startsWith('channel:')) {
      const ch = channelById.get(nextKey.slice('channel:'.length));
      const cat = resolveChannelModels(ch);
      setAddModel(cat.defaultModel);
      setAddEffort(cat.defaultEffort || 'high');
    } else {
      const h = (nextKey.replace(/^builtin:/, '') || 'codex') as HarnessKind;
      const cat = resolveHarnessModels(modelCatalogs, hosts[0]?.id, h);
      setAddModel(cat.defaultModel);
      setAddEffort(cat.defaultEffort || 'high');
    }
  }

  async function handleAddMember(group: ModelGroupItem) {
    const cleanModel = addModel.trim();
    if (!cleanModel) return;
    let nextMember: ModelGroupItem['members'][number];
    if (addTargetKey.startsWith('channel:')) {
      const cid = addTargetKey.slice('channel:'.length);
      const ch = channelById.get(cid);
      if (!ch) return;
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
      setNotice(`「${cleanModel}」已在「${group.name}」中，无需重复添加`);
      setAddingSlug(null);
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
            onClick={() => {
              setAddingSlug(group.slug);
              handleSelectAddTarget(enabledChannels[0] ? `channel:${enabledChannels[0].id}` : 'builtin:codex');
            }}
          >
            + 添加成员（内置 CLI / 自定义渠道）
          </button>
        </div>
      );
    }

    const activeAddCatalog = addTargetKey.startsWith('channel:')
      ? resolveChannelModels(channelById.get(addTargetKey.slice('channel:'.length)), addModel)
      : resolveHarnessModels(
          modelCatalogs,
          hosts[0]?.id,
          (addTargetKey.replace(/^builtin:/, '') || 'codex') as HarnessKind,
          addModel,
        );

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
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(140px, 100%), 1fr))', gap: 6 }}>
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
            onChange={(e) => setAddModel(e.target.value)}
            placeholder="模型 ID"
          />
          <datalist id={`quota-models-${group.slug}`}>
            {activeAddCatalog.models.map((m) => (
              <option key={m.id} value={m.id} />
            ))}
          </datalist>

          <StudioSelect
            ariaLabel="推理强度"
            value={addEffort}
            onChange={setAddEffort}
            options={['low', 'medium', 'high', 'xhigh'].map((eff) => ({
              value: eff,
              label: EFFORT_LABELS[eff] ?? eff,
            }))}
          />
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAddingSlug(null)}>
            取消
          </Button>
          <Button type="button" size="sm" variant="primary" onClick={() => void handleAddMember(group)}>
            确认添加
          </Button>
        </div>
      </div>
    );
  }

  const activeHosts = hosts.filter((h) => !h.revokedAt);

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 1120 }}>
      {embedded ? (
        <div className="cc-embedded-action-bar">
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            主动窗口额度采集 + 被动限流感知 · 支持跨引擎等价切换组与拖拽排序
          </span>
          <Button type="button" variant="primary" size="sm" disabled={busy} onClick={handleRefresh}>
            <RefreshIcon size={14} /> 立即刷新额度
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
            <RefreshIcon size={14} /> 立即刷新额度
          </Button>
        </div>
      )}

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      <div className="cc-settings-grid">
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, alignContent: 'start', minWidth: 0 }}>
          {activeHosts.length === 0 ? (
            <Card title="暂无已配对主机">
              <p style={{ margin: 0, color: 'var(--dim)' }}>配对主机后将自动上报各 CLI 额度状态。</p>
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
                    <div style={{ fontSize: 12, color: 'var(--dim)' }}>
                      暂无额度快照（点击右上角「立即刷新额度」或运行一次任务后自动更新）。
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
                            ? (disp.remainingPct ?? 0)
                            : disp.barFillPct;
                        const color = primaryExhausted
                          ? 'var(--red)'
                          : primaryWarning
                            ? 'var(--amber)'
                            : 'var(--green)';
                        return (
                          <div
                            key={q.id}
                            style={{
                              padding: 10,
                              borderRadius: 8,
                              background: 'var(--well)',
                              border: `1px solid ${disp.exhausted ? 'rgba(239, 68, 68, 0.35)' : disp.warning ? 'var(--amberline)' : 'var(--hair)'}`,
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
                                    refreshing={busy}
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
                                      try {
                                        await quotasApi.deleteState(q.id);
                                        setNotice(`已清除 ${q.modelKey || q.harness} 的限流状态`);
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
                              style={{
                                height: 6,
                                borderRadius: 99,
                                background: primaryExhausted ? 'var(--redwash)' : 'var(--raised)',
                                border: primaryExhausted ? '1px solid var(--redline)' : 'none',
                                overflow: 'hidden',
                              }}
                            >
                              <div
                                style={{
                                  width: `${primaryExhausted ? 100 : Math.max(primaryBarPct, 2)}%`,
                                  height: '100%',
                                  background: color,
                                  opacity: primaryExhausted ? 0.65 : 1,
                                }}
                              />
                            </div>
                            {disp.weeklyRemainingPct !== null && (
                              <div className="v3-quota-window-row mono">
                                <span>
                                  周配额 {disp.weeklyRemainingPct <= 0 ? '已耗尽' : `剩余 ${disp.weeklyRemainingPct}%（已用 ${disp.weeklyUsedPct}%）`}
                                </span>
                                <div
                                  className="v3-quota-mini-bar"
                                  style={disp.weeklyRemainingPct <= 0 ? { background: 'var(--redwash)' } : undefined}
                                >
                                  <div
                                    style={{
                                      width: `${disp.weeklyRemainingPct <= 0 ? 100 : disp.weeklyRemainingPct}%`,
                                      background:
                                        disp.weeklyRemainingPct <= 0
                                          ? 'var(--red)'
                                          : disp.weeklyRemainingPct <= 20
                                            ? 'var(--amber)'
                                            : 'var(--blue)',
                                      opacity: disp.weeklyRemainingPct <= 0 ? 0.65 : 1,
                                    }}
                                  />
                                </div>
                                {disp.weeklyResetText && <span>重置 {disp.weeklyResetText}</span>}
                              </div>
                            )}
                            <div className="cc-quota-meta-line">
                              <span>
                                {disp.sourceLabel === 'passive_stats'
                                  ? '本地统计'
                                  : disp.sourceLabel === 'active_rpc'
                                    ? '实时采集'
                                    : disp.sourceLabel === 'passive_event'
                                      ? '限流感知'
                                      : disp.sourceLabel === 'soft_budget'
                                        ? '软预算'
                                        : disp.sourceLabel}
                              </span>
                              {disp.resetText && <span>· {disp.resetText} 后重置</span>}
                              {disp.sampledAtIso && (
                                <span className="mono">
                                  ·{' '}
                                  {new Date(disp.sampledAtIso).toLocaleTimeString('zh-CN', {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                    hour12: false,
                                  })}{' '}
                                  更新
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
                        <span className="mono" style={{ color: 'var(--quiet)' }}>0{i + 1}</span>
                        <HarnessBadge kind={m.harness} />
                        {m.channelId && (
                          <Badge tone="purple">{ch?.name ?? `渠道 ${m.channelId}`}</Badge>
                        )}
                        <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{m.model}</code>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                        <Badge>{m.effort}</Badge>
                        {group.members.length > 1 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-label={`移除 ${m.model}`}
                            onClick={() =>
                              void saveGroupMembers(
                                group.slug,
                                group.members.filter((_, idx) => idx !== i),
                                `已从「${group.name}」移除成员`,
                              )
                            }
                          >
                            ×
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
                  return (
                    <div
                      key={`${m.channelId ?? m.harness}-${m.model}-${i}`}
                      role="listitem"
                      draggable={!isMobileTouch}
                      onDragStart={() => {
                        if (!isMobileTouch) setDragIdx(i);
                      }}
                      onDragOver={(e) => {
                        if (!isMobileTouch) e.preventDefault();
                      }}
                      onDrop={() => {
                        if (!isMobileTouch && dragIdx !== null) {
                          void reorderFallback(dragIdx, i);
                          setDragIdx(null);
                        }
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
                        border: '1px solid var(--hair)',
                        cursor: isMobileTouch ? 'default' : 'grab',
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 160px' }}>
                        <span className="mono" style={{ color: 'var(--quiet)' }}>
                          {isMobileTouch ? `0${i + 1}` : `⋮⋮ 0${i + 1}`}
                        </span>
                        <HarnessBadge kind={m.harness} />
                        {m.channelId && (
                          <Badge tone="purple">{ch?.name ?? `渠道 ${m.channelId}`}</Badge>
                        )}
                        <code style={{ fontSize: 12, overflowWrap: 'anywhere' }}>{m.model} · {m.effort}</code>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`上移 ${m.model}`}
                          disabled={i === 0}
                          onClick={() => void reorderFallback(i, i - 1)}
                        >
                          ↑
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          aria-label={`下移 ${m.model}`}
                          disabled={i === fallbackGroup.members.length - 1}
                          onClick={() => void reorderFallback(i, i + 1)}
                        >
                          ↓
                        </Button>
                        {fallbackGroup.members.length > 1 && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-label={`移除备选 ${m.model}`}
                            onClick={() =>
                              void saveGroupMembers(
                                fallbackGroup.slug,
                                fallbackGroup.members.filter((_, idx) => idx !== i),
                                '已更新默认编码备选链',
                              )
                            }
                          >
                            ×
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
