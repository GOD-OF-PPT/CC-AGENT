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
import { Badge, Banner, Button, Card, HarnessBadge, StudioSelect } from '../../components/ui/primitives';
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
  const [activeTab, setActiveTab] = useState<'schedules' | 'usage'>('schedules');
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [mode, setMode] = useState<'task' | 'watchdog_task' | 'wake_task'>('task');
  const [targetTaskId, setTargetTaskId] = useState('');
  const [name, setName] = useState('');
  const [triggerKind, setTriggerKind] = useState<'cron' | 'delay'>('cron');
  const [delayMinutes, setDelayMinutes] = useState('15');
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
    const isExistingTaskMode = mode === 'watchdog_task' || mode === 'wake_task';
    const pid = projectId || projects[0]?.id;
    const trimmedTarget = targetTaskId.trim();
    const parsedDelayMins = Number(delayMinutes);
    if (!name.trim()) return;
    if (triggerKind === 'cron' && !cronExpr.trim()) return;
    if (triggerKind === 'delay' && (!Number.isFinite(parsedDelayMins) || parsedDelayMins <= 0)) {
      setError('请填写大于 0 的倒计时分钟数');
      return;
    }
    if (isExistingTaskMode && !trimmedTarget) {
      setError('请填写目标会话 ID（例如 t-d1694dd2）');
      return;
    }
    if (!isExistingTaskMode && !pid) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const selectedCh = channelId ? channelById.get(channelId) : undefined;
      const chCat = selectedCh ? resolveChannelModels(selectedCh) : null;
      await automationsApi.create({
        ...(isExistingTaskMode ? { targetTaskId: trimmedTarget } : { projectId: pid }),
        mode,
        name: name.trim(),
        ...(triggerKind === 'delay'
          ? {
              cronExpr: '@once',
              delaySeconds: Math.max(1, Math.round(parsedDelayMins * 60)),
              maxRuns: 1,
            }
          : {
              cronExpr: cronExpr.trim(),
            }),
        timezone: 'Asia/Shanghai',
        prompt: prompt.trim() || name.trim(),
        harness,
        ...(channelId ? { channelId } : {}),
        ...(chCat?.defaultModel ? { model: chCat.defaultModel, effort: chCat.defaultEffort } : {}),
        offlinePolicy,
      });
      setName('');
      setPrompt('');
      setTargetTaskId('');
      setNotice(
        mode === 'watchdog_task'
          ? '已创建云端防停守护规则'
          : triggerKind === 'delay'
            ? `已创建单次倒计时唤醒（${parsedDelayMins} 分钟后触发一次）`
            : mode === 'wake_task'
              ? '已创建定时唤醒规则'
              : '已创建 Cron 定时自动化任务',
      );
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '创建定时任务失败');
    } finally {
      setBusy(false);
    }
  }

  function renderModeBadge(autoMode: AutomationItem['mode']) {
    if (autoMode === 'watchdog_task') return <Badge tone="amber">防停守护</Badge>;
    if (autoMode === 'wake_task') return <Badge tone="purple">定时唤醒</Badge>;
    if (autoMode === 'workflow') return <Badge tone="blue">工作流</Badge>;
    return <Badge tone="default">新建任务</Badge>;
  }

  function formatRunStatus(status: string): string {
    if (status === 'dispatched') return '已派发';
    if (status === 'revived') return '已自动续跑';
    if (status === 'woken') return '已唤醒';
    if (status === 'healthy_running') return '健康运行中';
    if (status === 'queued_offline') return '离线排队';
    if (status === 'skipped_offline') return '离线跳过';
    return status;
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <div style={{ minWidth: 0, flex: '1 1 220px' }}>
          <h1 style={{ margin: 0, fontSize: 18, color: 'var(--ink)' }}>定时自动化与用量统计</h1>
          <p style={{ margin: '4px 0 0', fontSize: 12.5, color: 'var(--dim)' }}>
            标准 5 段 Cron 与单次倒计时云端调度 · 多平台 Token 与限流趋势统计
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div className="v3-segmented" role="tablist" aria-label="自动化与用量分区">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'schedules'}
              className={activeTab === 'schedules' ? 'active' : ''}
              onClick={() => setActiveTab('schedules')}
            >
              定时任务 ({autos.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'usage'}
              className={activeTab === 'usage' ? 'active' : ''}
              onClick={() => setActiveTab('usage')}
            >
              近 30 天用量
            </button>
          </div>
          <Button type="button" size="sm" onClick={() => void refresh()}>
            刷新数据
          </Button>
        </div>
      </div>

      {error && <Banner tone="error">{error}</Banner>}
      {notice && <Banner tone="green">{notice}</Banner>}

      {activeTab === 'usage' && (
        usage ? (
          <Card
            title="近 30 天用量与运行统计"
            subtitle={usage.disclaimer}
            action={<Badge tone="blue">{usage.totals.sessions} 会话</Badge>}
          >
            <div className="cc-kpi-grid">
              <div className="cc-kpi-tile">
                <div className="cc-kpi-label">总输入 Token</div>
                <strong className="cc-kpi-value mono">{usage.totals.inputTokens.toLocaleString()}</strong>
              </div>
              <div className="cc-kpi-tile">
                <div className="cc-kpi-label">总输出 Token</div>
                <strong className="cc-kpi-value mono">{usage.totals.outputTokens.toLocaleString()}</strong>
              </div>
              <div className="cc-kpi-tile">
                <div className="cc-kpi-label">Codex 生图次数</div>
                <strong className="cc-kpi-value mono" style={{ color: 'var(--blue)' }}>{usage.totals.imageCalls}</strong>
              </div>
              <div className="cc-kpi-tile">
                <div className="cc-kpi-label">限流 / 额度错误</div>
                <strong
                  className="cc-kpi-value mono"
                  style={{ color: usage.totals.rateLimits > 0 ? 'var(--amber)' : 'var(--green)' }}
                >
                  {usage.totals.rateLimits}
                </strong>
              </div>
            </div>

            {usage.byHarness.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--dim)' }}>按执行器 CLI 汇总</div>
                {usage.byHarness.map((row) => (
                  <div key={row.harness} className="cc-usage-table-row">
                    <div>
                      <HarnessBadge kind={(row.harness as HarnessKind) || 'codex'} />
                    </div>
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
              <div style={{ display: 'grid', gap: 6, marginTop: 12 }}>
                <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--dim)' }}>
                  自定义模型渠道用量明细
                </div>
                {usage.byChannel.map((row) => (
                  <div key={row.channelId} className="cc-usage-table-row is-channel">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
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
        ) : (
          <Card title="近 30 天用量与运行统计">
            <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>正在加载用量统计…</div>
          </Card>
        )
      )}

      {activeTab === 'schedules' && (
        <>
          <details
            className="cc-card cc-auto-create-details"
            open={autos.length === 0 || (typeof window === 'undefined' ? true : window.innerWidth > 640)}
          >
            <summary className="cc-auto-create-summary">
              <div>
                <strong>新建定时自动化</strong>
                <span>支持 Cron 周期任务、云端防停守护与单次倒计时唤醒</span>
              </div>
              <span className="cc-auto-create-toggle-pill">+ 配置</span>
            </summary>
            <div style={{ display: 'grid', gap: 12, marginTop: 12 }}>
              <div className="cc-auto-fields-grid">
                <div className="cc-field">
                  <span className="cc-label">自动化模式</span>
                  <StudioSelect
                    ariaLabel="选择自动化模式"
                    value={mode}
                    onChange={(raw) => {
                      const next = raw as 'task' | 'watchdog_task' | 'wake_task';
                      setMode(next);
                      if (next === 'watchdog_task') {
                        setTriggerKind('cron');
                        setCronExpr('*/3 * * * *');
                        setOfflinePolicy('skip');
                      } else if (next === 'wake_task') {
                        setCronExpr('*/30 * * * *');
                        setOfflinePolicy('skip');
                      } else {
                        setCronExpr('0 9 * * *');
                      }
                    }}
                    options={[
                      { value: 'task', label: '新建独立会话' },
                      { value: 'watchdog_task', label: '防停守护已有会话' },
                      { value: 'wake_task', label: '定时唤醒已有会话 / 巡检汇报' },
                    ]}
                  />
                </div>
                <div className="cc-field">
                  <span className="cc-label">{mode === 'task' ? '目标项目' : '目标会话 ID'}</span>
                  {mode === 'task' ? (
                    <StudioSelect
                      ariaLabel="选择目标项目"
                      value={projectId}
                      onChange={setProjectId}
                      placeholder="暂无已登记项目（请先新建项目）"
                      options={projects.map((p) => ({ value: p.id, label: p.name }))}
                    />
                  ) : (
                    <input
                      className="cc-input mono"
                      value={targetTaskId}
                      onChange={(e) => setTargetTaskId(e.target.value)}
                      placeholder="目标会话 ID，如 t-d1694dd2"
                    />
                  )}
                </div>
                <label className="cc-field">
                  <span className="cc-label">任务名称</span>
                  <input
                    className="cc-input"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="任务名称（如每日巡检依赖）"
                  />
                </label>
                <div className="cc-field">
                  <span className="cc-label">触发方式</span>
                  <StudioSelect
                    ariaLabel="选择触发方式"
                    value={triggerKind}
                    onChange={(raw) => setTriggerKind(raw as 'cron' | 'delay')}
                    options={[
                      { value: 'cron', label: '周期 Cron' },
                      { value: 'delay', label: '单次倒计时 (分钟)' },
                    ]}
                  />
                </div>
                <label className="cc-field">
                  <span className="cc-label">{triggerKind === 'cron' ? 'Cron 表达式 (上海时区)' : '倒计时分钟数'}</span>
                  {triggerKind === 'cron' ? (
                    <input
                      className="cc-input mono"
                      value={cronExpr}
                      onChange={(e) => setCronExpr(e.target.value)}
                      placeholder="0 9 * * *"
                    />
                  ) : (
                    <input
                      type="number"
                      min={1}
                      className="cc-input mono"
                      value={delayMinutes}
                      onChange={(e) => setDelayMinutes(e.target.value)}
                      placeholder="分钟数，如 15"
                    />
                  )}
                </label>
                <div className="cc-field">
                  <span className="cc-label">执行器 / 模型渠道</span>
                  <StudioSelect
                    ariaLabel="选择执行器或自定义渠道"
                    value={channelId ? `channel:${channelId}` : `builtin:${harness}`}
                    onChange={(raw) => {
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
                    options={[
                      { value: 'builtin:codex', label: 'Codex', group: '内置订阅 CLI' },
                      { value: 'builtin:claude', label: 'Claude Code', group: '内置订阅 CLI' },
                      { value: 'builtin:droid', label: 'Factory Droid', group: '内置订阅 CLI' },
                      { value: 'builtin:antigravity', label: 'Antigravity', group: '内置订阅 CLI' },
                      { value: 'builtin:dsh', label: 'DeepSeek (dsh)', group: '内置订阅 CLI' },
                      ...enabledChannels.map((ch) => ({
                        value: `channel:${ch.id}`,
                        label: `${ch.name} (${ch.carrierHarness})`,
                        group: '自定义模型渠道',
                      })),
                    ]}
                  />
                </div>
                <div className="cc-field">
                  <span className="cc-label">宿主机离线策略</span>
                  <StudioSelect
                    ariaLabel="选择主机离线策略"
                    value={offlinePolicy}
                    onChange={(val) => setOfflinePolicy(val as 'queue' | 'skip')}
                    options={[
                      { value: 'queue', label: '入离线队列，上线后补跑' },
                      { value: 'skip', label: '跳过本次触发' },
                    ]}
                  />
                </div>
              </div>

              <label className="cc-field">
                <span className="cc-label">触发指令（选填，留空默认使用任务名称）</span>
                <textarea
                  className="cc-input"
                  style={{ minHeight: 68, padding: 8, resize: 'vertical' }}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="定时触发后下发给 Agent 的指令…"
                />
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={busy || !name.trim()}
                  onClick={() => void handleCreate()}
                >
                  创建定时任务
                </Button>
              </div>
            </div>
          </details>

          <Card title={`已配置的定时任务 (${autos.length})`}>
            {autos.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>尚未配置定时自动化任务。</div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {autos.map((a) => (
                  <div
                    key={a.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 10,
                      padding: '10px 12px',
                      borderRadius: 8,
                      background: 'var(--well)',
                      border: '1px solid var(--hair)',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ minWidth: 0, flex: '1 1 200px', overflowWrap: 'anywhere' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ color: 'var(--ink)', fontSize: 13 }}>{a.name}</strong>
                        {renderModeBadge(a.mode)}
                        <Badge tone={a.enabled ? 'green' : 'default'}>{a.enabled ? '运行中' : '已暂停'}</Badge>
                        {(a.maxRuns != null || (a.runCount ?? 0) > 0) && (
                          <Badge tone="blue">
                            {a.maxRuns != null ? `${a.runCount ?? 0}/${a.maxRuns} 次` : `已执行 ${a.runCount ?? 0} 次`}
                          </Badge>
                        )}
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--dim)', marginTop: 3 }}>
                        {a.cronExpr === '@once' && a.runAt
                          ? `单次 ${new Date(a.runAt).toLocaleString()}`
                          : `${a.cronExpr} (${a.timezone || 'Asia/Shanghai'})`}
                        {' · '}
                        {a.channelId ? `${channelById.get(a.channelId)?.name ?? a.channelId} (${a.harness})` : a.harness}
                        {' · '}离线：{a.offlinePolicy === 'skip' ? '跳过' : '排队补跑'}
                        {a.lastRunAt ? ` · 上次：${new Date(a.lastRunAt).toLocaleString()}` : ''}
                      </div>
                      {a.targetTaskId && (
                        <div style={{ marginTop: 4 }}>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => onOpenTask(a.targetTaskId!)}
                          >
                            目标会话：{a.targetTaskId} →
                          </Button>
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await automationsApi.update(a.id, { enabled: !a.enabled });
                            setNotice(a.enabled ? `已暂停「${a.name}」` : `已启用「${a.name}」`);
                            await refresh();
                          } catch (err) {
                            setError(err instanceof Error ? err.message : '更新状态失败');
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        {a.enabled ? '暂停' : '启用'}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setError(null);
                          try {
                            const r = await automationsApi.trigger(a.id);
                            setNotice(`已触发「${a.name}」（状态：${formatRunStatus(r.status)}）`);
                            await refresh();
                          } catch (err) {
                            setError(err instanceof Error ? err.message : '手动触发失败');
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
              <div style={{ display: 'grid', gap: 6 }}>
                {runs.slice(0, 12).map((r) => (
                  <div
                    key={r.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: 8,
                      padding: '7px 10px',
                      borderRadius: 6,
                      background: 'var(--well)',
                      border: '1px solid var(--hair)',
                      fontSize: 12,
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0, flex: '1 1 180px', overflowWrap: 'anywhere' }}>
                      <Badge
                        tone={
                          r.status === 'dispatched' ||
                          r.status === 'revived' ||
                          r.status === 'woken' ||
                          r.status === 'healthy_running'
                            ? 'green'
                            : r.status === 'queued_offline'
                              ? 'amber'
                              : 'default'
                        }
                      >
                        {formatRunStatus(r.status)}
                      </Badge>
                      <span style={{ color: 'var(--text)' }}>{r.note || r.automationId}</span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                        {new Date(r.triggeredAt).toLocaleString()}
                      </span>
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
        </>
      )}
    </div>
  );
}
