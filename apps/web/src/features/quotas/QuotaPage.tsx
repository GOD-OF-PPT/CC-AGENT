import { useEffect, useRef, useState } from 'react';
import { quotasApi, type HostItem, type ModelGroupItem, type QuotaStateItem } from '../../lib/api';
import { RefreshIcon } from '../../components/ui/icons';
import { Badge, Banner, Button, Card, HarnessBadge, StatusDot } from '../../components/ui/primitives';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { CodexQuotaInfoButton } from './CodexQuotaInfoPopover';

export function QuotaPage({ hosts, liveQuotas }: { hosts: HostItem[]; liveQuotas?: QuotaStateItem[] }) {
  const [items, setItems] = useState<QuotaStateItem[]>(() => liveQuotas ?? []);
  const [groups, setGroups] = useState<ModelGroupItem[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollTimersRef = useRef<number[]>([]);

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

  async function reorderFallback(fromIdx: number, toIdx: number) {
    if (!fallbackGroup || fromIdx === toIdx || toIdx < 0 || toIdx >= fallbackGroup.members.length) return;
    const next = [...fallbackGroup.members];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(toIdx, 0, moved);
    setGroups((prev) => prev.map((g) => (g.slug === 'default-fallback' ? { ...g, members: next } : g)));
    try {
      await quotasApi.updateGroup('default-fallback', next);
      setNotice('已保存默认备选链排序');
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存备选链失败');
    }
  }

  const activeHosts = hosts.filter((h) => !h.revokedAt);

  return (
    <div style={{ display: 'grid', gap: 16, maxWidth: 1120 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>执行器额度与切换策略</h1>
          <p style={{ margin: '2px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
            主动窗口额度采集 + 多平台被动限流感知，支持跨引擎等价模型组无损互通与拖拽重排备选链
          </p>
        </div>
        <Button type="button" variant="primary" size="sm" disabled={busy} onClick={handleRefresh}>
          <RefreshIcon size={14} /> 立即刷新额度
        </Button>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      <div className="cc-settings-grid">
        <div style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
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
                                  {disp.displayTargetLabel}
                                </span>
                                {q.harness === 'codex' && (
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
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <Badge tone={primaryExhausted ? 'red' : primaryWarning ? 'amber' : 'green'}>
                                  {disp.windowLabel} ·{' '}
                                  {primaryExhausted
                                    ? '已耗尽'
                                    : disp.remainingPct !== null
                                      ? `剩余 ${disp.remainingPct}%（已用 ${disp.usedPct}%）`
                                      : q.status}
                                  {disp.resetText ? ` · ${disp.resetText}` : ''}
                                </Badge>
                                {q.source === 'passive_event' && disp.exhausted && (
                                  <button
                                    type="button"
                                    className="cc-mini-btn"
                                    title="清除被动限流告警标记"
                                    onClick={async () => {
                                      try {
                                        await quotasApi.deleteState(q.id);
                                        setNotice(`已清除 ${q.harness} 的被动限流状态`);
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
                            <div style={{ height: 6, borderRadius: 99, background: 'var(--raised)', overflow: 'hidden' }}>
                              <div style={{ width: `${primaryBarPct}%`, height: '100%', background: color }} />
                            </div>
                            {disp.weeklyRemainingPct !== null && (
                              <div className="v3-quota-window-row mono">
                                <span>周配额 剩余 {disp.weeklyRemainingPct}%（已用 {disp.weeklyUsedPct}%）</span>
                                <div className="v3-quota-mini-bar">
                                  <div
                                    style={{
                                      width: `${disp.weeklyRemainingPct}%`,
                                      background:
                                        disp.weeklyRemainingPct <= 0
                                          ? 'var(--red)'
                                          : disp.weeklyRemainingPct <= 20
                                            ? 'var(--amber)'
                                            : 'var(--blue)',
                                    }}
                                  />
                                </div>
                                {disp.weeklyResetText && <span>重置 {disp.weeklyResetText}</span>}
                              </div>
                            )}
                            <div style={{ fontSize: 11, color: 'var(--quiet)' }}>
                              来源：{disp.sourceLabel}
                              {disp.resetText ? ` · 重置倒计时 ${disp.resetText}` : ''}
                              {disp.resetIso ? ` (${new Date(disp.resetIso).toLocaleString()})` : ''}
                              {disp.sampledAtIso ? ` · 更新于 ${new Date(disp.sampledAtIso).toLocaleTimeString()}` : ''}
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

        <div style={{ display: 'grid', gap: 12, alignContent: 'start' }}>
          {equivGroups.map((group) => (
            <Card
              key={group.slug}
              title={group.name}
              subtitle="同档模型限流时可一键无损跨平台切换"
            >
              <div style={{ display: 'grid', gap: 8 }}>
                {group.members.map((m, i) => (
                  <div
                    key={`${group.slug}-${m.harness}-${m.model}-${i}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: 'var(--well)',
                      border: '1px solid var(--hair)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="mono" style={{ color: 'var(--quiet)' }}>0{i + 1}</span>
                      <HarnessBadge kind={m.harness} />
                      <code style={{ fontSize: 12 }}>{m.model}</code>
                    </div>
                    <Badge>{m.effort}</Badge>
                  </div>
                ))}
              </div>
            </Card>
          ))}

          {fallbackGroup && (
            <Card title={fallbackGroup.name} subtitle="支持拖拽排序或点击上/下移调整切换优先级">
              <div role="list" style={{ display: 'grid', gap: 8 }}>
                {fallbackGroup.members.map((m, i) => (
                  <div
                    key={`${m.harness}-${m.model}-${i}`}
                    role="listitem"
                    draggable
                    onDragStart={() => setDragIdx(i)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => {
                      if (dragIdx !== null) {
                        void reorderFallback(dragIdx, i);
                        setDragIdx(null);
                      }
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: 'var(--well)',
                      border: '1px solid var(--hair)',
                      cursor: 'grab',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span className="mono" style={{ color: 'var(--quiet)' }}>⋮⋮ 0{i + 1}</span>
                      <HarnessBadge kind={m.harness} />
                      <code style={{ fontSize: 12 }}>{m.model} · {m.effort}</code>
                    </div>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`上移 ${m.model}`}
                        disabled={i === 0}
                        onClick={() => reorderFallback(i, i - 1)}
                      >
                        ↑
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`下移 ${m.model}`}
                        disabled={i === fallbackGroup.members.length - 1}
                        onClick={() => reorderFallback(i, i + 1)}
                      >
                        ↓
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
