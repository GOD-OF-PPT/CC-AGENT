import type { HarnessKind } from '@cc-agent/protocol';
import { useEffect, useMemo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { Badge, Button, FieldHint, StatePanel, StudioSelect } from '../../components/ui/primitives';
import type {
  AutomationItem,
  CcAgentSelfOptimizationStatus,
  HostItem,
  ModelChannelItem,
  ProjectItem,
  StoredHarnessCatalogItem,
  TaskItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import { formatDateTimeSafe } from './selfopt/types';
import {
  formatAutomationModeLabel,
  getAutomationRunDotTone,
  getAutomationRunTone,
  humanizeAutomationDiagnostic,
} from './automationDiagnostics';

export type CreateAutomationMode = 'task' | 'watchdog_task' | 'wake_task' | 'backlog_drain';
export type ScheduleFields = Pick<AutomationItem, 'cronExpr' | 'prompt'>;
export type ScheduleDraft = ScheduleFields & { id: string; original: ScheduleFields };

export interface AutomationRunSummaryItem {
  id: string;
  automationId: string;
  taskId: string | null;
  status: string;
  note: string | null;
  triggeredAt: string;
}

export interface SchedulesWorkspaceProps {
  autos: AutomationItem[];
  runs: AutomationRunSummaryItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  hostById: Map<string, HostItem>;
  autoById: Map<string, AutomationItem>;
  enabledChannels: ModelChannelItem[];
  channelById: Map<string, ModelChannelItem>;
  effectiveCatalogs: StoredHarnessCatalogItem[];
  selfOptStatus: CcAgentSelfOptimizationStatus | null;
  selectedOptProjectId: string;
  initialLoading: boolean;
  loadFailed: boolean;
  error: string | null;
  busyKey: string | null;
  createOpen: boolean;
  onChangeCreateOpen: (open: boolean) => void;
  showAllRuns: boolean;
  onToggleShowAllRuns: () => void;
  // Create form fields
  mode: CreateAutomationMode;
  onChangeMode: (next: CreateAutomationMode) => void;
  projectId: string;
  onChangeProjectId: (next: string) => void;
  targetTaskId: string;
  onChangeTargetTaskId: (next: string) => void;
  name: string;
  onChangeName: (next: string) => void;
  triggerKind: 'cron' | 'delay';
  onChangeTriggerKind: (next: 'cron' | 'delay') => void;
  delayMinutes: string;
  onChangeDelayMinutes: (next: string) => void;
  cronExpr: string;
  onChangeCronExpr: (next: string) => void;
  drainPreset: 'parallel:2' | 'parallel:3' | 'serial:1';
  onChangeDrainPreset: (next: 'parallel:2' | 'parallel:3' | 'serial:1') => void;
  harness: HarnessKind;
  channelId: string | null;
  autoModel: string;
  autoEffort: string;
  onSelectCreateExecutor: (raw: string, hostId: string | null) => void;
  onSelectCreateModel: (nextModel: string, efforts: string[]) => void;
  onChangeAutoEffort: (next: string) => void;
  offlinePolicy: 'queue' | 'skip';
  onChangeOfflinePolicy: (next: 'queue' | 'skip') => void;
  prompt: string;
  onChangePrompt: (next: string) => void;
  formError: string | null;
  onClearFormError: () => void;
  onCreate: () => void;
  // Inline schedule edit & row actions
  scheduleDraft: ScheduleDraft | null;
  scheduleDirty: boolean;
  scheduleEditError: string | null;
  savingScheduleId: string | null;
  onStartEdit: (item: AutomationItem) => void;
  onUpdateDraft: (next: ScheduleDraft) => void;
  onCancelEdit: () => void;
  onSaveEdit: (item: AutomationItem, draft: ScheduleDraft) => void;
  onToggleEnabled: (item: AutomationItem) => void;
  onTriggerNow: (item: AutomationItem) => void;
  armedDeleteId: string | null;
  onRequestDelete: (item: AutomationItem) => void;
  onOpenTask: (taskId: string) => void;
  onOpenBacklogForProject: (projectId: string) => void;
  onRefresh: () => void;
  formatRunStatus: (status: string) => string;
  parseBacklogDrainSpec: (
    item: Pick<AutomationItem, 'prompt' | 'drainMode' | 'maxConcurrency'>,
  ) => { mode: 'serial' | 'parallel'; maxConcurrency: number };
}

const DEFAULT_AUTO_PAGE_SIZE = 12;
const DEFAULT_RUN_PAGE_SIZE = 12;

export function SchedulesWorkspace({
  autos,
  runs,
  projects,
  tasks,
  hostById,
  autoById,
  enabledChannels,
  channelById,
  effectiveCatalogs,
  selfOptStatus,
  initialLoading,
  loadFailed,
  error,
  busyKey,
  createOpen,
  onChangeCreateOpen,
  showAllRuns,
  onToggleShowAllRuns,
  mode,
  onChangeMode,
  projectId,
  onChangeProjectId,
  targetTaskId,
  onChangeTargetTaskId,
  name,
  onChangeName,
  triggerKind,
  onChangeTriggerKind,
  delayMinutes,
  onChangeDelayMinutes,
  cronExpr,
  onChangeCronExpr,
  drainPreset,
  onChangeDrainPreset,
  harness,
  channelId,
  autoModel,
  autoEffort,
  onSelectCreateExecutor,
  onSelectCreateModel,
  onChangeAutoEffort,
  offlinePolicy,
  onChangeOfflinePolicy,
  prompt,
  onChangePrompt,
  formError,
  onClearFormError,
  onCreate,
  scheduleDraft,
  scheduleDirty,
  scheduleEditError,
  savingScheduleId,
  onStartEdit,
  onUpdateDraft,
  onCancelEdit,
  onSaveEdit,
  onToggleEnabled,
  onTriggerNow,
  armedDeleteId,
  onRequestDelete,
  onOpenTask,
  onOpenBacklogForProject,
  onRefresh,
  formatRunStatus,
  parseBacklogDrainSpec,
}: SchedulesWorkspaceProps) {
  const [search, setSearch] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'enabled' | 'paused' | 'offline'>('all');
  const [modeFilter, setModeFilter] = useState<'all' | AutomationItem['mode']>('all');
  const [showAllAutos, setShowAllAutos] = useState(false);
  const [selectedAutoId, setSelectedAutoId] = useState<string>(() => autos[0]?.id ?? '');
  const [runScope, setRunScope] = useState<'selected' | 'all'>('all');
  const [mobilePane, setMobilePane] = useState<'list' | 'detail' | 'runs'>('list');

  useEffect(() => {
    if (autos.length === 0) {
      if (selectedAutoId) setSelectedAutoId('');
      return;
    }
    if (!selectedAutoId || !autos.some((a) => a.id === selectedAutoId)) {
      setSelectedAutoId(autos[0]!.id);
    }
  }, [autos, selectedAutoId]);

  useEffect(() => {
    if (createOpen) {
      setMobilePane('detail');
    }
  }, [createOpen]);

  useEffect(() => {
    if (scheduleDraft) {
      setSelectedAutoId(scheduleDraft.id);
      setMobilePane('detail');
    }
  }, [scheduleDraft]);

  const guardImeEnterKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      if (e.key === 'Enter') e.preventDefault();
    }
  };

  const isTargetHostOffline = (item: AutomationItem): boolean => {
    const h = hostById.get(item.hostId) ?? null;
    return Boolean(h && !h.online);
  };

  const enabledCount = useMemo(() => autos.filter((a) => a.enabled).length, [autos]);
  const offlineCount = useMemo(
    () => autos.filter((a) => isTargetHostOffline(a)).length,
    [autos, hostById],
  );
  const hasFilter = Boolean(search.trim() || statusFilter !== 'all' || modeFilter !== 'all');

  const filteredAutos = useMemo(() => {
    const q = search.trim().toLowerCase();
    return autos.filter((a) => {
      if (statusFilter === 'enabled' && !a.enabled) return false;
      if (statusFilter === 'paused' && a.enabled) return false;
      if (statusFilter === 'offline' && !isTargetHostOffline(a)) return false;
      if (modeFilter !== 'all' && a.mode !== modeFilter) return false;
      if (q && !a.name.toLowerCase().includes(q) && !a.cronExpr.toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [autos, search, statusFilter, modeFilter, hostById]);

  const activeAuto = useMemo(
    () =>
      filteredAutos.find((a) => a.id === selectedAutoId) ??
      autos.find((a) => a.id === selectedAutoId) ??
      filteredAutos[0] ??
      null,
    [filteredAutos, autos, selectedAutoId],
  );

  // H9: Paginate at 12 while keeping active / editing item visible
  const pagedAutos = useMemo(() => {
    if (showAllAutos || filteredAutos.length <= DEFAULT_AUTO_PAGE_SIZE) return filteredAutos;
    const base = filteredAutos.slice(0, DEFAULT_AUTO_PAGE_SIZE);
    const keepId = scheduleDraft?.id || activeAuto?.id || '';
    if (keepId && !base.some((a) => a.id === keepId)) {
      const target = filteredAutos.find((a) => a.id === keepId);
      if (target) return [...base, target];
    }
    return base;
  }, [filteredAutos, showAllAutos, scheduleDraft?.id, activeAuto?.id]);

  const scopedRuns = useMemo(() => {
    if (runScope === 'selected' && activeAuto) {
      return runs.filter((r) => r.automationId === activeAuto.id);
    }
    return runs;
  }, [runs, runScope, activeAuto]);

  const visibleRuns = showAllRuns ? scopedRuns : scopedRuns.slice(0, DEFAULT_RUN_PAGE_SIZE);

  const createHostId = projects.find((p) => p.id === (projectId || projects[0]?.id))?.hostId ?? null;
  const createCh = channelId ? channelById.get(channelId) : undefined;
  const createCat = createCh
    ? resolveChannelModels(createCh, autoModel || undefined, effectiveCatalogs, createHostId)
    : resolveHarnessModels(effectiveCatalogs, createHostId, harness, autoModel || undefined);
  const createModelOptions = createCat.models.map((m) => ({
    value: m.id,
    label: formatModelOptionLabel(m),
  }));
  const effectiveCreateModel = autoModel || createCat.defaultModel;
  if (effectiveCreateModel && !createModelOptions.some((o) => o.value === effectiveCreateModel)) {
    createModelOptions.unshift({ value: effectiveCreateModel, label: `◎ ${effectiveCreateModel}` });
  }
  const createEffortsRaw = createCat.effortsForModel(effectiveCreateModel);
  const createEfforts = createEffortsRaw.length > 0 ? createEffortsRaw : ['low', 'medium', 'high'];
  const createSingleEff = createEfforts.length === 1;
  const createEffortOptions = createEfforts.map((e) => ({
    value: e,
    label: createSingleEff ? `${EFFORT_LABELS[e] || e} (固定)` : EFFORT_LABELS[e] || e,
  }));
  const effectiveCreateEffort = createEffortOptions.some((o) => o.value === autoEffort)
    ? autoEffort
    : createEffortOptions[0]?.value || 'high';

  const createFormNode = (
    <details
      className="cc-auto-create-sheet cc-auto-create-details"
      open={createOpen}
      onToggle={(e) => onChangeCreateOpen(e.currentTarget.open)}
    >
      <summary className="cc-auto-create-sr-summary">新建定时自动化</summary>
      <section className="cc-auto-form-surface" aria-label="新建定时自动化">
        <div className="cc-auto-form-head">
          <div>
            <h2 className="cc-auto-section-title">新建定时自动化</h2>
            <p className="cc-auto-section-sub">支持 Cron 周期任务、并发清池、防停守护与单次倒计时唤醒</p>
          </div>
          {autos.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => onChangeCreateOpen(false)}
            >
              收起配置
            </Button>
          )}
        </div>

        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (busyKey !== null || !name.trim()) return;
            onCreate();
          }}
          style={{ display: 'grid', gap: 12 }}
        >
          <div className="cc-auto-form-grid">
            <div className="cc-field">
              <span className="cc-label">自动化模式</span>
              <StudioSelect
                ariaLabel="选择自动化模式"
                value={mode}
                onChange={(raw) => onChangeMode(raw as CreateAutomationMode)}
                options={[
                  { value: 'task', label: '新建独立会话' },
                  { value: 'backlog_drain', label: '定时并发清池（功能树与问题池全部待修）' },
                  { value: 'watchdog_task', label: '防停守护已有会话' },
                  { value: 'wake_task', label: '定时唤醒已有会话 / 巡检汇报' },
                ]}
              />
            </div>

            <div className="cc-field">
              <span className="cc-label">
                {mode === 'task' || mode === 'backlog_drain' ? '目标项目' : '目标会话'}
              </span>
              {mode === 'task' || mode === 'backlog_drain' ? (
                <StudioSelect
                  ariaLabel="选择目标项目"
                  value={projectId}
                  onChange={onChangeProjectId}
                  placeholder="暂无已登记项目（请先新建项目）"
                  options={
                    mode === 'backlog_drain' && (selfOptStatus?.managedProjects?.length ?? 0) > 0
                      ? [
                          ...selfOptStatus!.managedProjects!.map((mp) => ({
                            value: mp.projectId,
                            label: `${mp.projectName} (${mp.hostName || mp.hostId})`,
                            group: '已托管自优化仓库',
                          })),
                          ...projects
                            .filter(
                              (p) =>
                                !p.id.startsWith('proj_chat_') &&
                                !selfOptStatus!.managedProjects!.some((mp) => mp.projectId === p.id),
                            )
                            .map((p) => ({ value: p.id, label: p.name, group: '其他项目' })),
                        ]
                      : mode === 'backlog_drain'
                        ? projects
                            .filter((p) => !p.id.startsWith('proj_chat_'))
                            .map((p) => ({ value: p.id, label: p.name }))
                        : projects.map((p) => ({ value: p.id, label: p.name }))
                  }
                />
              ) : (
                <div style={{ display: 'grid', gap: 6 }}>
                  {tasks.filter((t) => t.status !== 'cancelled' && t.status !== 'completed').length > 0 && (
                    <StudioSelect
                      ariaLabel="选择目标会话"
                      value={tasks.some((t) => t.id === targetTaskId.trim()) ? targetTaskId.trim() : ''}
                      placeholder="从已有会话中选择目标…"
                      onChange={(val) => {
                        onChangeTargetTaskId(val);
                        if (formError) onClearFormError();
                        if (!name.trim()) {
                          const picked = tasks.find((t) => t.id === val);
                          if (picked) {
                            const title = (picked.title?.trim() || picked.id).slice(0, 32);
                            onChangeName(
                              mode === 'watchdog_task' ? `${title} · 防停守护` : `${title} · 定时唤醒`,
                            );
                          }
                        }
                      }}
                      options={[...tasks]
                        .filter((t) => t.status !== 'cancelled' && t.status !== 'completed')
                        .sort((a, b) => Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || ''))
                        .slice(0, 60)
                        .map((t) => ({
                          value: t.id,
                          label: [t.title?.trim().slice(0, 36), t.harness.toUpperCase(), t.id]
                            .filter(Boolean)
                            .join(' · '),
                        }))}
                    />
                  )}
                  <input
                    className="cc-input mono"
                    aria-label="目标会话 ID"
                    value={targetTaskId}
                    onKeyDown={guardImeEnterKeyDown}
                    onChange={(e) => {
                      onChangeTargetTaskId(e.target.value);
                      if (formError) onClearFormError();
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
                onKeyDown={guardImeEnterKeyDown}
                onChange={(e) => {
                  onChangeName(e.target.value);
                  if (formError) onClearFormError();
                }}
                placeholder="任务名称（如每日巡检依赖）"
              />
            </label>

            {mode !== 'watchdog_task' && (
              <div className="cc-field">
                <span className="cc-label">触发方式</span>
                <StudioSelect
                  ariaLabel="选择触发方式"
                  value={triggerKind}
                  onChange={(raw) => {
                    onChangeTriggerKind(raw as 'cron' | 'delay');
                    onClearFormError();
                  }}
                  options={[
                    { value: 'cron', label: '周期 Cron' },
                    { value: 'delay', label: '单次倒计时 (分钟)' },
                  ]}
                />
              </div>
            )}

            <label className="cc-field">
              <span className="cc-label">
                {triggerKind === 'cron' ? 'Cron 表达式 (上海时区)' : '倒计时分钟数'}
              </span>
              {triggerKind === 'cron' ? (
                <>
                  <input
                    className="cc-input mono"
                    value={cronExpr}
                    onKeyDown={guardImeEnterKeyDown}
                    onChange={(e) => {
                      onChangeCronExpr(e.target.value);
                      if (formError) onClearFormError();
                    }}
                    placeholder="0 9 * * *"
                  />
                  <FieldHint>5 段格式（分 时 日 月 周），如 0 9 * * *（每日 9:00）</FieldHint>
                </>
              ) : (
                <input
                  type="number"
                  min={0.1}
                  step="any"
                  inputMode="numeric"
                  className="cc-input mono"
                  value={delayMinutes}
                  onKeyDown={guardImeEnterKeyDown}
                  onChange={(e) => {
                    onChangeDelayMinutes(e.target.value);
                    if (formError) onClearFormError();
                  }}
                  placeholder="分钟数，如 15"
                />
              )}
            </label>

            {mode === 'backlog_drain' ? (
              <div className="cc-field">
                <span className="cc-label">清池调度并发</span>
                <StudioSelect
                  ariaLabel="选择定时清池并发策略"
                  value={drainPreset}
                  onChange={(raw) => onChangeDrainPreset(raw as 'parallel:2' | 'parallel:3' | 'serial:1')}
                  options={[
                    { value: 'parallel:2', label: '并行 2 路（推荐 · 单 Worktree 内文件互斥）' },
                    { value: 'parallel:3', label: '并行 3 路（高速 · 单 Worktree 内文件互斥）' },
                    { value: 'serial:1', label: '串行 1 路（稳健单通道）' },
                  ]}
                />
                <FieldHint>自动沿用目标项目「策略与模型」已保存的 6 角色模型与备选轮转链</FieldHint>
              </div>
            ) : mode === 'task' ? (
              <>
                <div className="cc-field">
                  <span className="cc-label">执行器 / 模型渠道</span>
                  <StudioSelect
                    ariaLabel="选择执行器或自定义渠道"
                    value={channelId ? `channel:${channelId}` : `builtin:${harness}`}
                    onChange={(raw) => onSelectCreateExecutor(raw, createHostId)}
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
                  <span className="cc-label">执行模型 ({createModelOptions.length})</span>
                  <StudioSelect
                    ariaLabel="选择定时任务执行模型"
                    value={effectiveCreateModel}
                    disabled={createModelOptions.length === 0}
                    searchable
                    allowCustomValue
                    searchPlaceholder="搜索模型 ID 或名称…"
                    onChange={(nextModel) =>
                      onSelectCreateModel(nextModel, createCat.effortsForModel(nextModel))
                    }
                    options={createModelOptions}
                  />
                </div>
                <div className="cc-field">
                  <span className="cc-label">思考档位</span>
                  <StudioSelect
                    ariaLabel="选择定时任务思考档位"
                    value={effectiveCreateEffort}
                    disabled={createSingleEff}
                    onChange={onChangeAutoEffort}
                    options={createEffortOptions}
                  />
                </div>
              </>
            ) : (
              <FieldHint>沿用目标会话的执行器和模型</FieldHint>
            )}

            {mode !== 'watchdog_task' && (
              <div className="cc-field">
                <span className="cc-label">宿主机离线策略</span>
                <StudioSelect
                  ariaLabel="选择主机离线策略"
                  value={offlinePolicy}
                  onChange={(val) => onChangeOfflinePolicy(val as 'queue' | 'skip')}
                  options={[
                    { value: 'queue', label: '入离线队列，上线后补跑' },
                    { value: 'skip', label: '跳过本次触发' },
                  ]}
                />
              </div>
            )}
          </div>

          <label className="cc-field">
            <span className="cc-label">触发指令（选填，留空默认使用任务名称）</span>
            <textarea
              className="cc-input"
              style={{ minHeight: 68, padding: 8, resize: 'vertical' }}
              value={prompt}
              onChange={(e) => onChangePrompt(e.target.value)}
              placeholder="定时触发后下发给 Agent 的指令…"
            />
          </label>

          {formError && <FieldHint tone="error">{formError}</FieldHint>}

          <div className="cc-auto-form-footer">
            {!name.trim() ? <FieldHint>请先填写任务名称后再创建</FieldHint> : <span />}
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-tip={!name.trim() ? '请先填写任务名称后再创建' : undefined}
              loading={busyKey === 'create'}
              loadingLabel="创建中…"
              disabled={busyKey !== null || !name.trim()}
            >
              创建定时任务
            </Button>
          </div>
        </form>
      </section>
    </details>
  );

  const runsNode = runs.length > 0 && (
    <section className="cc-auto-section" aria-label="近期触发记录">
      <div className="cc-auto-section-head">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
          <h2 className="cc-auto-section-title">近期触发记录</h2>
          <span className="cc-auto-num">{scopedRuns.length} 条</span>
        </div>
        {activeAuto && (
          <div role="group" aria-label="筛选触发记录范围" style={{ display: 'flex', gap: 4 }}>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={runScope === 'selected'}
              onClick={() => setRunScope('selected')}
            >
              仅当前任务
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={runScope === 'all'}
              onClick={() => setRunScope('all')}
            >
              全部 ({runs.length})
            </Button>
          </div>
        )}
      </div>

      {visibleRuns.length === 0 ? (
        <StatePanel variant="empty" compact title="当前任务暂无近期触发记录" />
      ) : (
        <div className="cc-auto-run-list">
          {visibleRuns.map((r) => {
            const ownerAuto = autoById.get(r.automationId) ?? null;
            const runTone = getAutomationRunTone(r.status);
            const dotTone = getAutomationRunDotTone(r.status);
            const statusText = formatRunStatus(r.status);
            const diag = humanizeAutomationDiagnostic(
              r.note,
              ownerAuto ? ownerAuto.name : r.automationId,
            );
            return (
              <div
                key={r.id}
                data-testid={`automation-run-row-${r.id}`}
                className="cc-auto-run-row"
              >
                <span className="cc-auto-dot-col" aria-hidden="true">
                  <span className="cc-auto-dot" data-tone={dotTone} />
                </span>
                <div className="cc-auto-run-body">
                  <div className="cc-auto-run-top">
                    <div className="cc-auto-run-headline">
                      <Badge tone={runTone}>{statusText}</Badge>
                      <span className="cc-auto-run-title">{diag.headline}</span>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      <span className="cc-auto-num mono">{formatDateTimeSafe(r.triggeredAt)}</span>
                      {r.taskId && !r.taskId.startsWith('t-foundation-') ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => onOpenTask(r.taskId!)}
                        >
                          打开任务 →
                        </Button>
                      ) : ownerAuto?.mode === 'backlog_drain' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => onOpenBacklogForProject(ownerAuto.projectId)}
                        >
                          查看问题池 →
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <div className="cc-auto-run-sub">
                    {ownerAuto && (
                      <strong className="cc-auto-run-name">
                        {ownerAuto.name.length > 42 ? `${ownerAuto.name.slice(0, 40)}…` : ownerAuto.name}
                      </strong>
                    )}
                    {diag.rawDiagnostic && (
                      <details className="cc-auto-inline-disclosure">
                        <summary>诊断详情</summary>
                        <div className="cc-auto-inline-body">
                          <pre className="cc-auto-diag-pre mono" data-visual-diagnostic="1">
                            {diag.rawDiagnostic}
                          </pre>
                        </div>
                      </details>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {scopedRuns.length > DEFAULT_RUN_PAGE_SIZE && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8, paddingTop: 4 }}>
          <span className="cc-auto-num">
            {showAllRuns
              ? `已显示全部 ${scopedRuns.length} 条记录`
              : `当前仅显示最近 ${DEFAULT_RUN_PAGE_SIZE} 条（共 ${scopedRuns.length} 条）`}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={showAllRuns}
            onClick={onToggleShowAllRuns}
          >
            {showAllRuns ? '收起' : `展开全部 (${scopedRuns.length})`}
          </Button>
        </div>
      )}
    </section>
  );

  if (initialLoading) {
    return (
      <div className="cc-so-root cc-auto-pane">
        {createFormNode}
        <StatePanel variant="loading" compact title="正在加载定时任务…" />
      </div>
    );
  }

  if (loadFailed && autos.length === 0) {
    return (
      <div className="cc-so-root cc-auto-pane">
        {createFormNode}
        <StatePanel
          variant="error"
          compact
          title="定时任务列表加载失败"
          description={error || '无法连接服务端拉取定时任务配置。'}
          actionLabel="重试"
          onAction={onRefresh}
        />
      </div>
    );
  }

  if (autos.length === 0) {
    return (
      <div className="cc-so-root cc-auto-pane">
        <StatePanel
          variant="empty"
          compact
          title="尚未配置定时自动化任务"
          description="可在下方配置 Cron 周期任务、防停守护或单次倒计时唤醒。"
        />
        {createFormNode}
        {runsNode}
      </div>
    );
  }

  const activeDraft = activeAuto && scheduleDraft?.id === activeAuto.id ? scheduleDraft : null;
  const activeSaving = activeAuto ? savingScheduleId === activeAuto.id : false;
  const activeRowBusy = activeAuto
    ? busyKey === `toggle:${activeAuto.id}` ||
      busyKey === `trigger:${activeAuto.id}` ||
      busyKey === `delete:${activeAuto.id}` ||
      activeSaving
    : false;
  const activeDrain =
    activeAuto && activeAuto.mode === 'backlog_drain' ? parseBacklogDrainSpec(activeAuto) : null;
  const activeTargetOffline = activeAuto ? isTargetHostOffline(activeAuto) : false;
  const activeProjName = activeAuto
    ? selfOptStatus?.managedProjects?.find((mp) => mp.projectId === activeAuto.projectId)
        ?.projectName ||
      projects.find((p) => p.id === activeAuto.projectId)?.name ||
      null
    : null;
  const activeTargetTitle = activeAuto?.targetTaskId
    ? tasks.find((t) => t.id === activeAuto.targetTaskId)?.title?.trim()
    : null;
  const activeUsesTargetExecutor =
    activeAuto?.mode === 'watchdog_task' || activeAuto?.mode === 'wake_task';

  return (
    <div className="cc-so-root cc-auto-pane">
      {/* Narrow-container / Mobile pane switcher (visible <= 880px container or <= 960px viewport) */}
      <div className="cc-auto-pane-switch" role="group" aria-label="切换定时任务视图">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={mobilePane === 'list'}
          onClick={() => setMobilePane('list')}
        >
          任务目录 ({filteredAutos.length})
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-pressed={mobilePane === 'detail'}
          onClick={() => setMobilePane('detail')}
        >
          {createOpen ? '新建任务' : '当前详情'}
        </Button>
        {runs.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={mobilePane === 'runs'}
            onClick={() => setMobilePane('runs')}
          >
            触发记录 ({runs.length})
          </Button>
        )}
      </div>

      <div className="cc-auto-split" data-mobile-pane={mobilePane}>
        {/* Left Bounded Sticky Directory Rail (H15 / H16 / H17 / H21) */}
        <aside className="cc-auto-rail" aria-label="定时任务目录">
          <div className="cc-auto-rail-head">
            <div className="cc-auto-rail-metrics">
              <span>运行中 {enabledCount}/{autos.length}</span>
              <span className="cc-auto-signal-text" data-tone={offlineCount > 0 ? 'ask' : 'soft'}>
                {offlineCount > 0 ? `${offlineCount} 离线` : '主机全在线'}
              </span>
            </div>
            <input
              type="search"
              className="cc-input cc-auto-rail-search"
              aria-label="搜索定时任务"
              value={search}
              onKeyDown={guardImeEnterKeyDown}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="筛选任务…"
            />
            <div className="cc-auto-rail-controls">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-expanded={filtersOpen}
                onClick={() => setFiltersOpen((v) => !v)}
              >
                筛选 {filtersOpen ? '▴' : '▾'}
              </Button>
              {hasFilter ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setSearch('');
                    setStatusFilter('all');
                    setModeFilter('all');
                  }}
                >
                  重置筛选
                </Button>
              ) : (
                <span className="cc-auto-num" aria-live="polite">
                  共 {filteredAutos.length} 项
                </span>
              )}
            </div>
          </div>

          {filtersOpen && (
            <div className="cc-auto-rail-filters" role="group" aria-label="筛选定时任务条件">
              {(
                [
                  ['all', '全部'],
                  ['enabled', '运行'],
                  ['paused', '暂停'],
                  ['offline', '离线'],
                ] as const
              ).map(([st, label]) => (
                <Button
                  key={st}
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-pressed={statusFilter === st}
                  onClick={() => setStatusFilter(st)}
                >
                  {label}
                </Button>
              ))}
              {(['all', 'task', 'backlog_drain', 'watchdog_task', 'wake_task', 'workflow'] as const).map(
                (m) => (
                  <Button
                    key={m}
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-pressed={modeFilter === m}
                    onClick={() => setModeFilter(m)}
                  >
                    {m === 'all' ? '全部模式' : formatAutomationModeLabel(m)}
                  </Button>
                ),
              )}
            </div>
          )}

          {filteredAutos.length === 0 ? (
            <StatePanel
              variant="filtered-empty"
              compact
              title="无匹配定时任务"
              actionLabel="重置筛选"
              onAction={() => {
                setSearch('');
                setStatusFilter('all');
                setModeFilter('all');
              }}
            />
          ) : (
            <div className="cc-auto-dir-list">
              {pagedAutos.map((a) => {
                const offline = isTargetHostOffline(a);
                const dotTone = offline ? 'ask' : a.enabled ? 'ok' : 'soft';
                const isCurrent = !createOpen && activeAuto?.id === a.id;
                const toggleKey = `toggle:${a.id}`;
                const itemBusy =
                  busyKey === toggleKey ||
                  busyKey === `trigger:${a.id}` ||
                  busyKey === `delete:${a.id}` ||
                  savingScheduleId === a.id;
                return (
                  <div key={a.id} className="cc-auto-dir-item">
                    <button
                      type="button"
                      className="cc-auto-dir-row"
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        setSelectedAutoId(a.id);
                        if (createOpen) onChangeCreateOpen(false);
                        if (scheduleDraft && scheduleDraft.id !== a.id) onCancelEdit();
                        setMobilePane('detail');
                      }}
                    >
                      <span className="cc-auto-dir-dot-col" aria-hidden="true">
                        <span className="cc-auto-dot" data-tone={dotTone} />
                      </span>
                      <span className="cc-auto-dir-copy">
                        <span className="cc-auto-dir-title">{a.name}</span>
                        <span className="cc-auto-dir-sub">
                          <span className="cc-auto-dir-sub-left">
                            {formatAutomationModeLabel(a.mode)} ·{' '}
                            {a.cronExpr === '@once' ? '单次' : a.cronExpr}
                          </span>
                          {offline ? (
                            <span style={{ color: 'var(--signal-ask)' }}>离线</span>
                          ) : !a.enabled ? (
                            <span>暂停</span>
                          ) : null}
                        </span>
                      </span>
                    </button>
                    {!isCurrent && (
                      <div className="cc-auto-dir-hover-actions">
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          loading={busyKey === toggleKey}
                          loadingLabel={a.enabled ? '暂停中…' : '启用中…'}
                          disabled={itemBusy || Boolean(scheduleDraft)}
                          onClick={() => onToggleEnabled(a)}
                        >
                          {a.enabled ? '暂停' : '启用'}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {filteredAutos.length > DEFAULT_AUTO_PAGE_SIZE && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-expanded={showAllAutos}
              onClick={() => setShowAllAutos((v) => !v)}
            >
              {showAllAutos ? '收起目录' : `展开全部 (${filteredAutos.length})`}
            </Button>
          )}
        </aside>

        {/* Right Primary Workspace: Create Disclosure + Selected Task Hero Inspector + Scoped Runs */}
        <div className="cc-auto-main">
          <div className="cc-auto-detail-pane">
            {createFormNode}

            {!createOpen && activeAuto && (
              <section className="cc-auto-hero" aria-label="选中任务详情">
                <div className="cc-auto-hero-head">
                  <div style={{ display: 'grid', gap: 4, flex: '1 1 240px', minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span
                        className="cc-auto-dot"
                        data-tone={
                          activeTargetOffline ? 'ask' : activeAuto.enabled ? 'ok' : 'soft'
                        }
                      />
                      <span
                        className="cc-auto-signal-text"
                        data-tone={
                          activeTargetOffline ? 'ask' : activeAuto.enabled ? 'ok' : 'soft'
                        }
                      >
                        {activeTargetOffline
                          ? '宿主机离线'
                          : activeAuto.enabled
                            ? '运行中'
                            : '已暂停'}
                      </span>
                      <span className="cc-auto-num">{formatAutomationModeLabel(activeAuto.mode)}</span>
                      {activeDrain && (
                        <span className="cc-auto-num">
                          {activeDrain.mode === 'parallel'
                            ? `并行 ${activeDrain.maxConcurrency} 路`
                            : '串行 1 路'}
                        </span>
                      )}
                    </div>
                    <h2 className="cc-auto-hero-title">{activeAuto.name}</h2>
                  </div>

                  <div className="cc-auto-hero-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      loading={busyKey === `trigger:${activeAuto.id}`}
                      loadingLabel="触发中…"
                      disabled={activeRowBusy || Boolean(activeDraft)}
                      onClick={() => onTriggerNow(activeAuto)}
                    >
                      立即触发
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={busyKey === `toggle:${activeAuto.id}`}
                      loadingLabel={activeAuto.enabled ? '暂停中…' : '启用中…'}
                      disabled={activeRowBusy || Boolean(activeDraft)}
                      onClick={() => onToggleEnabled(activeAuto)}
                    >
                      {activeAuto.enabled ? '暂停' : '启用'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`编辑定时规则 ${activeAuto.name}`}
                      aria-expanded={Boolean(activeDraft)}
                      disabled={
                        activeRowBusy ||
                        (scheduleDraft !== null && !activeDraft) ||
                        savingScheduleId !== null
                      }
                      onClick={() => (activeDraft ? onCancelEdit() : onStartEdit(activeAuto))}
                    >
                      编辑规则
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={armedDeleteId === activeAuto.id ? 'danger' : 'ghost'}
                      aria-label={
                        armedDeleteId === activeAuto.id
                          ? `确认删除 ${activeAuto.name}`
                          : `删除 ${activeAuto.name}`
                      }
                      data-tip={
                        armedDeleteId === activeAuto.id
                          ? '3.5 秒内再次点击确认，按 Esc 取消'
                          : undefined
                      }
                      loading={busyKey === `delete:${activeAuto.id}`}
                      loadingLabel="删除中…"
                      disabled={activeRowBusy || Boolean(activeDraft)}
                      onClick={() => onRequestDelete(activeAuto)}
                    >
                      {armedDeleteId === activeAuto.id ? '确认删除？' : '删除'}
                    </Button>
                  </div>
                </div>

                {activeDraft ? (
                  <form
                    aria-label={`编辑定时规则 ${activeAuto.name}`}
                    className="cc-auto-inline-edit"
                    onSubmit={(event) => {
                      event.preventDefault();
                      onSaveEdit(activeAuto, activeDraft);
                    }}
                  >
                    {activeDraft.original.cronExpr !== '@once' && (
                      <label className="cc-field">
                        <span className="cc-label">
                          Cron 表达式 ({activeAuto.timezone || 'Asia/Shanghai'})
                        </span>
                        <input
                          className="cc-input mono"
                          value={activeDraft.cronExpr}
                          disabled={activeSaving}
                          onKeyDown={guardImeEnterKeyDown}
                          onChange={(event) =>
                            onUpdateDraft({ ...activeDraft, cronExpr: event.target.value })
                          }
                        />
                        <FieldHint>5 段格式（分 时 日 月 周）</FieldHint>
                      </label>
                    )}
                    <label className="cc-field">
                      <span className="cc-label">触发指令</span>
                      <textarea
                        className="cc-input"
                        rows={3}
                        style={{ resize: 'vertical' }}
                        value={activeDraft.prompt}
                        disabled={activeSaving}
                        onChange={(event) =>
                          onUpdateDraft({ ...activeDraft, prompt: event.target.value })
                        }
                      />
                    </label>
                    {scheduleEditError && (
                      <div role="alert">
                        <FieldHint tone="error">{scheduleEditError}</FieldHint>
                      </div>
                    )}
                    <div className="cc-so-flex-wrap">
                      <Button
                        type="submit"
                        size="sm"
                        variant="primary"
                        disabled={!scheduleDirty || activeRowBusy}
                        loading={activeSaving}
                        loadingLabel="保存中…"
                      >
                        保存定时规则
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={activeSaving}
                        onClick={onCancelEdit}
                      >
                        取消编辑
                      </Button>
                    </div>
                  </form>
                ) : (
                  <>
                    <div className="cc-auto-kv-grid">
                      <div className="cc-auto-kv">
                        <span className="cc-auto-kv-label">
                          调度周期 ({activeAuto.timezone || 'Asia/Shanghai'})
                        </span>
                        <span className="cc-auto-kv-val mono">
                          {activeAuto.cronExpr === '@once' && activeAuto.runAt
                            ? `单次 ${formatDateTimeSafe(activeAuto.runAt)}`
                            : activeAuto.cronExpr}
                        </span>
                      </div>
                      <div className="cc-auto-kv">
                        <span className="cc-auto-kv-label">执行配置</span>
                        <span className="cc-auto-kv-val">
                          {activeAuto.mode === 'backlog_drain'
                            ? `${activeProjName ? `${activeProjName} · ` : ''}沿用项目 6 角色模型与轮转链`
                            : activeUsesTargetExecutor
                              ? '沿用目标会话执行器'
                              : activeAuto.channelId
                                ? `${channelById.get(activeAuto.channelId)?.name ?? activeAuto.channelId} (${activeAuto.harness})`
                                : activeAuto.harness}
                        </span>
                      </div>
                      <div className="cc-auto-kv">
                        <span className="cc-auto-kv-label">宿主机与离线策略</span>
                        <span className="cc-auto-kv-val">
                          {hostById.get(activeAuto.hostId)?.name ?? activeAuto.hostId} · 离线
                          {activeAuto.offlinePolicy === 'skip' ? '跳过' : '排队补跑'}
                        </span>
                      </div>
                      <div className="cc-auto-kv">
                        <span className="cc-auto-kv-label">执行进度</span>
                        <span className="cc-auto-kv-val mono">
                          {activeAuto.maxRuns != null
                            ? `${activeAuto.runCount ?? 0}/${activeAuto.maxRuns} 次`
                            : `已执行 ${activeAuto.runCount ?? 0} 次`}
                          {activeAuto.lastRunAt ? ` · 上次 ${formatDateTimeSafe(activeAuto.lastRunAt)}` : ''}
                        </span>
                      </div>
                    </div>

                    {activeAuto.prompt && (
                      <div className="cc-auto-prompt-box">{activeAuto.prompt}</div>
                    )}

                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      {activeAuto.targetTaskId ? (
                        activeAuto.targetTaskId.startsWith('t-foundation-') ? (
                          <span className="cc-auto-num">内部只读洗炼载体</span>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            style={{ maxWidth: '100%', whiteSpace: 'normal', overflowWrap: 'anywhere' }}
                            onClick={() => onOpenTask(activeAuto.targetTaskId!)}
                          >
                            目标会话：{activeTargetTitle || activeAuto.targetTaskId} →
                          </Button>
                        )
                      ) : activeAuto.mode === 'backlog_drain' ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid={`open-backlog-for-${activeAuto.id}`}
                          onClick={() => onOpenBacklogForProject(activeAuto.projectId)}
                        >
                          查看问题池与清池进度 →
                        </Button>
                      ) : null}
                    </div>
                  </>
                )}
              </section>
            )}
          </div>

          <div className="cc-auto-runs-pane">{runsNode}</div>
        </div>
      </div>
    </div>
  );
}
