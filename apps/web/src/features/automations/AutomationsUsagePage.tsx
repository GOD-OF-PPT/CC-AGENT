import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useState } from 'react';
import {
  automationsApi,
  usageApi,
  type AutomationItem,
  type ModelChannelItem,
  type ProjectItem,
  type TaskItem,
  type UsageSummaryResponse,
} from '../../lib/api';
import { formatUiError } from '../../lib/uiError';
import { Badge, Banner, Button, Card, FieldHint, HarnessBadge, StatePanel, StudioSelect } from '../../components/ui/primitives';
import { useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import { resolveChannelModels } from '../../lib/modelCatalog';

interface AutomationsUsagePageProps {
  projects: ProjectItem[];
  tasks?: TaskItem[];
  modelChannels?: ModelChannelItem[];
  onOpenTask: (taskId: string) => void;
}

const DEFAULT_CRON_BY_MODE: Record<'task' | 'watchdog_task' | 'wake_task', string> = {
  task: '0 9 * * *',
  watchdog_task: '*/3 * * * *',
  wake_task: '*/30 * * * *',
};

function formatDateTimeSafe(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isValidFiveFieldCron(expr: string): boolean {
  const trimmed = expr.trim();
  if (!trimmed) return false;
  if (trimmed === '@once') return true;
  const parts = trimmed.split(/\s+/);
  return parts.length === 5 && parts.every((p) => /^[\d*,/-]+$/.test(p));
}

export function AutomationsUsagePage({
  projects,
  tasks = [],
  modelChannels = [],
  onOpenTask,
}: AutomationsUsagePageProps) {
  const [autos, setAutos] = useState<AutomationItem[]>([]);
  const [runs, setRuns] = useState<Array<{ id: string; automationId: string; taskId: string | null; status: string; note: string | null; triggeredAt: string }>>([]);
  const [usage, setUsage] = useState<UsageSummaryResponse | null>(null);
  const [initialLoading, setInitialLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [activeTab, setActiveTab] = useState<'schedules' | 'usage'>('schedules');
  const [createOpen, setCreateOpen] = useState(() => (typeof window === 'undefined' ? true : window.innerWidth > 640));
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [projectId, setProjectId] = useState(projects[0]?.id || '');
  const [mode, setMode] = useState<'task' | 'watchdog_task' | 'wake_task'>('task');
  const [targetTaskId, setTargetTaskId] = useState('');
  const [name, setName] = useState('');
  const [triggerKind, setTriggerKind] = useState<'cron' | 'delay'>('cron');
  const [delayMinutes, setDelayMinutes] = useState('15');
  const [cronExpr, setCronExpr] = useState(DEFAULT_CRON_BY_MODE.task);
  const [prompt, setPrompt] = useState('');
  const [harness, setHarness] = useState<HarnessKind>('codex');
  const [channelId, setChannelId] = useState<string | null>(null);
  const [offlinePolicy, setOfflinePolicy] = useState<'queue' | 'skip'>('queue');
  const enabledChannels = modelChannels.filter((c) => c.enabled);
  const channelById = new Map(modelChannels.map((c) => [c.id, c]));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const deleteConfirm = useKeyedConfirmArm(3500);

  async function refresh(isManual = false) {
    if (isManual) setRefreshing(true);
    setError(null);
    try {
      const [aRes, uRes] = await Promise.all([automationsApi.list(), usageApi.summary(30)]);
      setAutos(aRes.items);
      setRuns(aRes.recentRuns ?? []);
      setUsage(uRes);
      setLoadFailed(false);
      if (aRes.items.length === 0) {
        setCreateOpen(true);
      }
    } catch (err) {
      setLoadFailed(true);
      setError(formatUiError(err, '加载自动化与用量数据失败'));
    } finally {
      setInitialLoading(false);
      if (isManual) setRefreshing(false);
    }
  }

  useEffect(() => {
    void refresh(false);
  }, []);

  useEffect(() => {
    if (!projectId && projects[0]) setProjectId(projects[0].id);
  }, [projects, projectId]);

  async function handleCreate() {
    const isExistingTaskMode = mode === 'watchdog_task' || mode === 'wake_task';
    const pid = projectId || projects[0]?.id;
    const trimmedTarget = targetTaskId.trim();
    const parsedDelayMins = Number(delayMinutes);
    setFormError(null);
    setError(null);
    setNotice(null);
    if (!name.trim()) {
      setFormError('请填写自动化任务名称');
      return;
    }
    if (triggerKind === 'cron') {
      if (!cronExpr.trim()) {
        setFormError('请填写 5 段 Cron 表达式（例如 0 9 * * * 表示每天 09:00）');
        return;
      }
      if (!isValidFiveFieldCron(cronExpr)) {
        setFormError('Cron 表达式需为标准 5 段格式（分 时 日 月 周），例如 0 9 * * * 或 */15 * * * *');
        return;
      }
    }
    if (triggerKind === 'delay' && (!Number.isFinite(parsedDelayMins) || parsedDelayMins <= 0)) {
      setFormError('请填写大于 0 的倒计时分钟数');
      return;
    }
    if (isExistingTaskMode && !trimmedTarget) {
      setFormError('请填写目标会话 ID（例如 t-d1694dd2）');
      return;
    }
    if (!isExistingTaskMode && !pid) {
      setFormError('暂无已登记项目，请先在侧栏新建项目后再创建定时任务');
      return;
    }
    setBusyKey('create');
    try {
      const selectedCh = channelId ? channelById.get(channelId) : undefined;
      const chCat = selectedCh ? resolveChannelModels(selectedCh) : null;
      const delaySec = Math.max(1, Math.round(parsedDelayMins * 60));
      await automationsApi.create({
        ...(isExistingTaskMode ? { targetTaskId: trimmedTarget } : { projectId: pid }),
        mode,
        name: name.trim(),
        ...(triggerKind === 'delay'
          ? {
              cronExpr: '@once',
              delaySeconds: delaySec,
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
            ? `已创建单次倒计时唤醒（约 ${parsedDelayMins} 分钟 / ${delaySec} 秒后触发一次）`
            : mode === 'wake_task'
              ? '已创建定时唤醒规则'
              : '已创建 Cron 定时自动化任务',
      );
      await refresh(false);
    } catch (err) {
      setFormError(formatUiError(err, '创建定时任务失败'));
    } finally {
      setBusyKey(null);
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
    if (status === 'failed' || status === 'error') return '执行失败';
    return `状态：${status}`;
  }

  const visibleRuns = showAllRuns ? runs : runs.slice(0, 12);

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
          <Button
            type="button"
            size="sm"
            loading={refreshing}
            loadingLabel="刷新中…"
            disabled={refreshing || initialLoading}
            onClick={() => void refresh(true)}
          >
            刷新数据
          </Button>
        </div>
      </div>

      {error && (
        <Banner
          tone="error"
          onDismiss={() => setError(null)}
          action={
            <Button type="button" size="sm" onClick={() => void refresh(true)}>
              重试
            </Button>
          }
        >
          {error}
        </Banner>
      )}
      {notice && (
        <Banner tone="green" onDismiss={() => setNotice(null)}>
          {notice}
        </Banner>
      )}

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

            {usage.byHarness.length > 0 ? (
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
            ) : (
              <FieldHint>近 30 天暂无按执行器维度汇总的调用记录</FieldHint>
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
        ) : initialLoading ? (
          <StatePanel variant="loading" title="正在加载近 30 天用量统计…" />
        ) : (
          <StatePanel
            variant="error"
            title="用量统计加载失败"
            description={error || '无法连接服务端拉取用量统计，请重试。'}
            actionLabel="重新加载"
            onAction={() => void refresh(true)}
          />
        )
      )}

      {activeTab === 'schedules' && (
        <>
          <details
            className="cc-card cc-auto-create-details"
            open={createOpen}
            onToggle={(e) => setCreateOpen(e.currentTarget.open)}
          >
            <summary className="cc-auto-create-summary">
              <div>
                <strong>新建定时自动化</strong>
                <span>支持 Cron 周期任务、云端防停守护与单次倒计时唤醒</span>
              </div>
              <span className="cc-auto-create-toggle-pill">
                {createOpen ? '收起配置' : '+ 配置'}
              </span>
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
                      const wasDefaultCron = Object.values(DEFAULT_CRON_BY_MODE).includes(cronExpr.trim());
                      setMode(next);
                      setFormError(null);
                      if (next === 'watchdog_task') {
                        setTriggerKind('cron');
                        if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.watchdog_task);
                        setOfflinePolicy('skip');
                      } else if (next === 'wake_task') {
                        if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.wake_task);
                        setOfflinePolicy('skip');
                      } else {
                        if (wasDefaultCron) setCronExpr(DEFAULT_CRON_BY_MODE.task);
                        setOfflinePolicy('queue');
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
                  <span className="cc-label">{mode === 'task' ? '目标项目' : '目标会话'}</span>
                  {mode === 'task' ? (
                    <StudioSelect
                      ariaLabel="选择目标项目"
                      value={projectId}
                      onChange={setProjectId}
                      placeholder="暂无已登记项目（请先新建项目）"
                      options={projects.map((p) => ({ value: p.id, label: p.name }))}
                    />
                  ) : (
                    <div style={{ display: 'grid', gap: 6 }}>
                      {tasks.filter((t) => t.status !== 'cancelled' && t.status !== 'completed').length > 0 && (
                        <StudioSelect
                          ariaLabel="选择目标会话"
                          value={
                            tasks.some((t) => t.id === targetTaskId.trim())
                              ? targetTaskId.trim()
                              : ''
                          }
                          placeholder="从已有会话中选择目标…"
                          onChange={(val) => {
                            setTargetTaskId(val);
                            if (formError) setFormError(null);
                            if (!name.trim()) {
                              const picked = tasks.find((t) => t.id === val);
                              if (picked) {
                                setName(
                                  mode === 'watchdog_task'
                                    ? `${picked.title.slice(0, 32)} · 防停守护`
                                    : `${picked.title.slice(0, 32)} · 定时唤醒`,
                                );
                              }
                            }
                          }}
                          options={[...tasks]
                            .filter((t) => t.status !== 'cancelled' && t.status !== 'completed')
                            .sort(
                              (a, b) =>
                                Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || ''),
                            )
                            .slice(0, 60)
                            .map((t) => ({
                              value: t.id,
                              label: `${t.title.slice(0, 36)} · ${t.harness.toUpperCase()} · ${t.id}`,
                            }))}
                        />
                      )}
                      <input
                        className="cc-input mono"
                        value={targetTaskId}
                        onChange={(e) => {
                          setTargetTaskId(e.target.value);
                          if (formError) setFormError(null);
                        }}
                        placeholder={
                          tasks.length > 0
                            ? '或直接输入目标会话 ID，如 t-d1694dd2'
                            : '目标会话 ID，如 t-d1694dd2'
                        }
                      />
                    </div>
                  )}
                </div>
                <label className="cc-field">
                  <span className="cc-label">任务名称</span>
                  <input
                    className="cc-input"
                    value={name}
                    onChange={(e) => {
                      setName(e.target.value);
                      if (formError) setFormError(null);
                    }}
                    placeholder="任务名称（如每日巡检依赖）"
                  />
                </label>
                <div className="cc-field">
                  <span className="cc-label">触发方式</span>
                  <StudioSelect
                    ariaLabel="选择触发方式"
                    value={triggerKind}
                    onChange={(raw) => {
                      setTriggerKind(raw as 'cron' | 'delay');
                      setFormError(null);
                    }}
                    options={[
                      { value: 'cron', label: '周期 Cron' },
                      { value: 'delay', label: '单次倒计时 (分钟)' },
                    ]}
                  />
                </div>
                <label className="cc-field">
                  <span className="cc-label">{triggerKind === 'cron' ? 'Cron 表达式 (上海时区)' : '倒计时分钟数'}</span>
                  {triggerKind === 'cron' ? (
                    <>
                      <input
                        className="cc-input mono"
                        value={cronExpr}
                        onChange={(e) => {
                          setCronExpr(e.target.value);
                          if (formError) setFormError(null);
                        }}
                        placeholder="0 9 * * *"
                      />
                      <FieldHint>5 段格式（分 时 日 月 周），如 0 9 * * *（每日 9:00）</FieldHint>
                    </>
                  ) : (
                    <input
                      type="number"
                      min={1}
                      step={1}
                      className="cc-input mono"
                      value={delayMinutes}
                      onChange={(e) => {
                        setDelayMinutes(e.target.value);
                        if (formError) setFormError(null);
                      }}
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

              {formError && <FieldHint tone="error">{formError}</FieldHint>}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                {!name.trim() ? (
                  <FieldHint>请先填写任务名称后再创建</FieldHint>
                ) : (
                  <span />
                )}
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  loading={busyKey === 'create'}
                  loadingLabel="创建中…"
                  disabled={busyKey !== null || !name.trim()}
                  onClick={() => void handleCreate()}
                >
                  创建定时任务
                </Button>
              </div>
            </div>
          </details>

          <Card title={`已配置的定时任务 (${autos.length})`}>
            {initialLoading ? (
              <StatePanel variant="loading" compact title="正在加载定时任务…" />
            ) : loadFailed && autos.length === 0 ? (
              <StatePanel
                variant="error"
                compact
                title="定时任务列表加载失败"
                description={error || '无法连接服务端拉取定时任务配置。'}
                actionLabel="重试"
                onAction={() => void refresh(true)}
              />
            ) : autos.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>尚未配置定时自动化任务。</div>
            ) : (
              <div style={{ display: 'grid', gap: 8 }}>
                {autos.map((a) => {
                  const toggleKey = `toggle:${a.id}`;
                  const triggerKey = `trigger:${a.id}`;
                  const delKey = `delete:${a.id}`;
                  const rowBusy = busyKey === toggleKey || busyKey === triggerKey || busyKey === delKey;
                  return (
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
                            ? `单次 ${formatDateTimeSafe(a.runAt)}`
                            : `${a.cronExpr} (${a.timezone || 'Asia/Shanghai'})`}
                          {' · '}
                          {a.channelId ? `${channelById.get(a.channelId)?.name ?? a.channelId} (${a.harness})` : a.harness}
                          {' · '}离线：{a.offlinePolicy === 'skip' ? '跳过' : '排队补跑'}
                          {a.lastRunAt ? ` · 上次：${formatDateTimeSafe(a.lastRunAt)}` : ''}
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
                          loading={busyKey === toggleKey}
                          loadingLabel={a.enabled ? '暂停中…' : '启用中…'}
                          disabled={rowBusy}
                          onClick={async () => {
                            setBusyKey(toggleKey);
                            setError(null);
                            setNotice(null);
                            try {
                              await automationsApi.update(a.id, { enabled: !a.enabled });
                              setNotice(a.enabled ? `已暂停「${a.name}」` : `已启用「${a.name}」`);
                              await refresh(false);
                            } catch (err) {
                              setError(formatUiError(err, '更新状态失败'));
                            } finally {
                              setBusyKey(null);
                            }
                          }}
                        >
                          {a.enabled ? '暂停' : '启用'}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          loading={busyKey === triggerKey}
                          loadingLabel="触发中…"
                          disabled={rowBusy}
                          onClick={async () => {
                            setBusyKey(triggerKey);
                            setError(null);
                            setNotice(null);
                            try {
                              const r = await automationsApi.trigger(a.id);
                              setNotice(`已触发「${a.name}」（状态：${formatRunStatus(r.status)}）`);
                              await refresh(false);
                            } catch (err) {
                              setError(formatUiError(err, '手动触发失败'));
                            } finally {
                              setBusyKey(null);
                            }
                          }}
                        >
                          立即触发
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          aria-label={deleteConfirm.armedKey === a.id ? `确认删除 ${a.name}` : `删除 ${a.name}`}
                          data-tip={deleteConfirm.armedKey === a.id ? '3.5 秒内再次点击确认，按 Esc 取消' : undefined}
                          loading={busyKey === delKey}
                          loadingLabel="删除中…"
                          disabled={rowBusy}
                          onClick={() =>
                            deleteConfirm.trigger(a.id, async () => {
                              setBusyKey(delKey);
                              setError(null);
                              setNotice(null);
                              try {
                                await automationsApi.delete(a.id);
                                setNotice(`已删除定时任务「${a.name}」`);
                                await refresh(false);
                              } catch (err) {
                                setError(formatUiError(err, `删除定时任务「${a.name}」失败`));
                              } finally {
                                setBusyKey(null);
                              }
                            })
                          }
                        >
                          {deleteConfirm.armedKey === a.id ? '确认删除？' : '删除'}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>

          {runs.length > 0 && (
            <Card title={`近期触发记录 (${runs.length})`}>
              <div style={{ display: 'grid', gap: 6 }}>
                {visibleRuns.map((r) => (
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
                              : r.status === 'failed' || r.status === 'error'
                                ? 'red'
                                : 'default'
                        }
                      >
                        {formatRunStatus(r.status)}
                      </Badge>
                      <span style={{ color: 'var(--text)' }}>{r.note || r.automationId}</span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--quiet)' }}>
                        {formatDateTimeSafe(r.triggeredAt)}
                      </span>
                    </div>
                    {r.taskId && (
                      <Button type="button" size="sm" variant="ghost" onClick={() => onOpenTask(r.taskId!)}>
                        打开任务 →
                      </Button>
                    )}
                  </div>
                ))}
                {runs.length > 12 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingTop: 4 }}>
                    <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                      {showAllRuns ? `已显示全部 ${runs.length} 条记录` : `当前仅显示最近 12 条（共 ${runs.length} 条）`}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setShowAllRuns((v) => !v)}
                    >
                      {showAllRuns ? '收起' : `展开全部 (${runs.length})`}
                    </Button>
                  </div>
                )}
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
