import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useState } from 'react';
import {
  automationsApi,
  usageApi,
  type AutomationItem,
  type ModelChannelItem,
  type ProjectItem,
  type UsageSummaryResponse,
} from '../../lib/api';
import { Badge, Banner, Button, Card, HarnessBadge } from '../../components/ui/primitives';
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { resolveChannelModels } from '../../lib/modelCatalog';

interface AutomationsUsagePageProps {
  projects: ProjectItem[];
  modelChannels?: ModelChannelItem[];
  onOpenTask: (taskId: string) => void;
}

export function AutomationsUsagePage({
  projects,
  modelChannels = [],
  onOpenTask,
}: AutomationsUsagePageProps) {
  const [autos, setAutos] = useState<AutomationItem[]>([]);
  const [runs, setRuns] = useState<Array<{ id: string; automationId: string; taskId: string | null; status: string; note: string | null; triggeredAt: string }>>([]);
  const [usage, setUsage] = useState<UsageSummaryResponse | null>(null);
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [name, setName] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');
  const [prompt, setPrompt] = useState('');
  const [harness, setHarness] = useState<HarnessKind>('codex');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [offlinePolicy, setOfflinePolicy] = useState<'queue' | 'skip'>('queue');
  const enabledChannels = modelChannels.filter((c) => c.enabled);
  const channelById = new Map(modelChannels.map((c) => [c.id, c]));
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const deleteConfirm = useKeyedConfirmArm(3500);

  async function refresh() {
    try {
      const [aRes, uRes] = await Promise.all([automationsApi.list(), usageApi.summary(30)]);
      setAutos(aRes.items);
      setRuns(aRes.recentRuns ?? []);
      setUsage(uRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : '加载自动化与用量数据失败');
    }
  }

  useEffect(() => {
    void refresh();
  }, []);

  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id);
  }, [projects, projectId]);

  async function handleCreate() {
    const pid = projectId || projects[0]?.id;
    if (!pid || !name.trim() || !cronExpr.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const selectedCh = channelId ? channelById.get(channelId) : undefined;
      const chCat = selectedCh ? resolveChannelModels(selectedCh) : null;
      await automationsApi.create({
        projectId: pid,
        name: name.trim(),
        cronExpr: cronExpr.trim(),
        prompt: prompt.trim() || name.trim(),
        harness,
        ...(channelId ? { channelId } : {}),
        ...(chCat?.defaultModel ? { model: chCat.defaultModel, effort: chCat.defaultEffort } : {}),
        offlinePolicy,
      });
      setName('');
      setPrompt('');
      setNotice('已创建 Cron 定时自动化任务');
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建定时任务失败');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>定时自动化与用量统计</h1>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
            标准 5 段 Cron 云端调度（支持主机离线排队或跳过）· 多平台 Token 与限流趋势统计
          </p>
        </div>
        <Button type="button" size="sm" onClick={() => void refresh()}>
          刷新数据
        </Button>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {usage && (
        <Card
          title="近 30 天用量与运行统计"
          subtitle={usage.disclaimer}
          action={<Badge tone="blue">{usage.totals.sessions} 会话</Badge>}
        >
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(140px, 100%), 1fr))', gap: 10, marginBottom: 12 }}>
            <div className="cc-code-block">
              <div style={{ fontSize: 11, color: 'var(--dim)' }}>总输入 Token</div>
              <strong style={{ fontSize: 18, color: 'var(--ink)' }}>{usage.totals.inputTokens.toLocaleString()}</strong>
            </div>
            <div className="cc-code-block">
              <div style={{ fontSize: 11, color: 'var(--dim)' }}>总输出 Token</div>
              <strong style={{ fontSize: 18, color: 'var(--ink)' }}>{usage.totals.outputTokens.toLocaleString()}</strong>
            </div>
            <div className="cc-code-block">
              <div style={{ fontSize: 11, color: 'var(--dim)' }}>Codex 生图次数</div>
              <strong style={{ fontSize: 18, color: 'var(--blue)' }}>{usage.totals.imageCalls}</strong>
            </div>
            <div className="cc-code-block">
              <div style={{ fontSize: 11, color: 'var(--dim)' }}>限流 / 额度错误</div>
              <strong style={{ fontSize: 18, color: usage.totals.rateLimits > 0 ? 'var(--amber)' : 'var(--green)' }}>
                {usage.totals.rateLimits}
              </strong>
            </div>
          </div>

          {usage.byHarness.length > 0 && (
            <div style={{ display: 'grid', gap: 6 }}>
              {usage.byHarness.map((row) => (
                <div
                  key={row.harness}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--well)',
                    border: '1px solid var(--hair)',
                    fontSize: 12,
                  }}
                >
                  <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                  <span className="mono">{row.sessions} 会话</span>
                  <span className="mono">
                    In {row.inputTokens.toLocaleString()} / Out {row.outputTokens.toLocaleString()}
                  </span>
                  <span className="mono" style={{ color: row.rateLimits > 0 ? 'var(--amber)' : 'var(--dim)' }}>
                    限流 {row.rateLimits}
                  </span>
                </div>
              ))}
            </div>
          )}

          {usage.byChannel && usage.byChannel.length > 0 && (
            <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--dim)' }}>
                自定义模型渠道用量明细
              </div>
              {usage.byChannel.map((row) => (
                <div
                  key={row.channelId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 8,
                    padding: '6px 10px',
                    borderRadius: 8,
                    background: 'var(--well)',
                    border: '1px solid var(--hair)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <Badge tone="purple">{row.channelName}</Badge>
                    <HarnessBadge kind={(row.carrierHarness as HarnessKind) || 'claude'} />
                  </div>
                  <span className="mono">{row.sessions} 会话</span>
                  <span className="mono">
                    In {row.inputTokens.toLocaleString()} / Out {row.outputTokens.toLocaleString()}
                  </span>
                  <span className="mono" style={{ color: 'var(--blue)' }}>
                    ${row.estimatedCostUsd.toFixed(4)}
                  </span>
                  <span className="mono" style={{ color: row.rateLimits > 0 ? 'var(--amber)' : 'var(--dim)' }}>
                    限流 {row.rateLimits}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <Card title="新建 Cron 定时自动化" subtitle="例如每日 09:00 检查新 Issue 并创建任务（0 9 * * *）">
        <div style={{ display: 'grid', gap: 10 }}>
          <div className="cc-auto-form-grid">
            <select className="cc-input" value={projectId} onChange={(e) => setProjectId(e.target.value)}>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <input className="cc-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="任务名称（如每日巡检依赖）" />
            <input className="cc-input mono" value={cronExpr} onChange={(e) => setCronExpr(e.target.value)} placeholder="0 9 * * *" />
          </div>
          <div className="cc-auto-form-grid">
            <select
              className="cc-input"
              value={channelId ? `channel:${channelId}` : `builtin:${harness}`}
              onChange={(e) => {
                const raw = e.target.value;
                if (raw.startsWith('channel:')) {
                  const cid = raw.slice('channel:'.length);
                  const ch = channelById.get(cid);
                  if (ch) {
                    setChannelId(ch.id);
                    setHarness(ch.carrierHarness);
                  }
                } else {
                  setChannelId(null);
                  setHarness((raw.replace(/^builtin:/, '') || 'codex') as HarnessKind);
                }
              }}
            >
              <optgroup label="内置订阅 CLI">
                <option value="builtin:codex">Codex</option>
                <option value="builtin:claude">Claude Code</option>
                <option value="builtin:droid">Factory Droid</option>
                <option value="builtin:antigravity">Antigravity</option>
                <option value="builtin:dsh">DeepSeek (dsh)</option>
              </optgroup>
              {enabledChannels.length > 0 && (
                <optgroup label="自定义模型渠道">
                  {enabledChannels.map((ch) => (
                    <option key={ch.id} value={`channel:${ch.id}`}>
                      {ch.name} ({ch.carrierHarness})
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
            <select className="cc-input" value={offlinePolicy} onChange={(e) => setOfflinePolicy(e.target.value as 'queue' | 'skip')}>
              <option value="queue">主机离线时：入离线队列等待上线补跑</option>
              <option value="skip">主机离线时：跳过本次触发</option>
            </select>
            <Button type="button" variant="primary" size="sm" disabled={busy || !name.trim()} onClick={() => void handleCreate()}>
              创建定时任务
            </Button>
          </div>
          <textarea
            className="cc-input"
            style={{ height: 56, padding: 8 }}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="定时触发后下发给 Agent 的指令…"
          />
        </div>
      </Card>

      <Card title={`已配置的定时任务 (${autos.length})`}>
        {autos.length === 0 ? (
          <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>尚未配置定时自动化任务。</div>
        ) : (
          <div style={{ display: 'grid', gap: 6 }}>
            {autos.map((a) => (
              <div
                key={a.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 10,
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'var(--well)',
                  border: '1px solid var(--hair)',
                  minWidth: 0,
                }}
              >
                <div style={{ minWidth: 0, flex: '1 1 180px', overflowWrap: 'anywhere' }}>
                  <strong style={{ color: 'var(--ink)', fontSize: 13 }}>{a.name}</strong>
                  <div className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
                    {a.cronExpr} · {a.channelId ? `${channelById.get(a.channelId)?.name ?? a.channelId} (${a.harness})` : a.harness} · 离线策略：{a.offlinePolicy}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const r = await automationsApi.trigger(a.id);
                        setNotice(`已触发 ${a.name}（状态：${r.status}）`);
                        await refresh();
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    立即触发
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    disabled={busy}
                    onClick={() =>
                      deleteConfirm.trigger(a.id, async () => {
                        await automationsApi.delete(a.id);
                        setNotice(`已删除定时任务「${a.name}」`);
                        await refresh();
                      })
                    }
                  >
                    {deleteConfirm.armedKey === a.id ? '确认删除？' : '删除'}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      {runs.length > 0 && (
        <Card title={`近期触发记录 (${runs.length})`}>
          <div style={{ display: 'grid', gap: 4 }}>
            {runs.slice(0, 12).map((r) => (
              <div
                key={r.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                  padding: '6px 8px',
                  borderRadius: 6,
                  background: 'var(--well)',
                  fontSize: 12,
                  minWidth: 0,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 160px', overflowWrap: 'anywhere' }}>
                  <Badge tone={r.status === 'dispatched' ? 'green' : r.status === 'queued_offline' ? 'amber' : 'default'}>
                    {r.status}
                  </Badge>
                  <span style={{ color: 'var(--dim)' }}>{r.note || r.automationId}</span>
                </div>
                {r.taskId && (
                  <Button type="button" size="sm" variant="ghost" onClick={() => onOpenTask(r.taskId!)}>
                    打开任务 →
                  </Button>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
