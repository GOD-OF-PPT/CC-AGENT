import { useEffect, useRef, type ReactNode } from 'react';
import { Badge, Button, DisabledHint, StudioSelect } from '../../../components/ui/primitives';
import type {
  CcAgentSelfOptimizationStatus,
  FoundationStatus,
  ModelChannelItem,
  RoleExecutorOverrides,
  StoredHarnessCatalogItem,
} from '../../../lib/api';
import { RoleExecutorsOverridePanel } from '../FeatureTreePipelinePanels';
import { formatCronHumanHint, type SelfOptBusyScopes } from './types';

export interface SelfOptPolicyAndModelsProps {
  selfOptStatus: CcAgentSelfOptimizationStatus | null;
  foundationStatus: FoundationStatus | null;
  projectName: string;
  activeProjectId: string | null;
  isResidentProject: boolean;
  hostOffline: boolean;
  busyScopes: SelfOptBusyScopes;
  // Primary executor controls
  optExecSelectValue: string;
  optExecOptions: Array<{ value: string; label: string; group: string }>;
  optModelValue: string;
  optModelOptions: Array<{ value: string; label: string }>;
  optEffortValue: string;
  optEffortOptions: Array<{ value: string; label: string }>;
  singleFixedEffort: boolean;
  // Role overrides & rotation chain
  effectiveCatalogs: StoredHarnessCatalogItem[];
  channelById: Map<string, ModelChannelItem>;
  effectiveOptHostId: string | null;
  renderRotationChain: () => ReactNode;
  // Callbacks
  onUpdateDisposalPolicy: (val: 'auto_merge_low_risk' | 'review_card') => void;
  onUpdateUiDisposalPolicy: (val: 'auto_merge_low_risk' | 'review_card') => void;
  onToggleProjectEnabled: () => void;
  onSynthesizeBench: () => void;
  onSelectExecutorRaw: (raw: string) => void;
  onSelectModel: (nextModel: string) => void;
  onSelectEffort: (nextEffort: string) => void;
  onSyncLiveModels: () => void;
  onSaveRoleExecutors: (next: RoleExecutorOverrides) => Promise<void>;
  onRoleDraftDirtyChange: (dirty: boolean) => void;
  onOpenFoundationTab: () => void;
}

export function SelfOptPolicyAndModels({
  selfOptStatus,
  foundationStatus,
  projectName,
  activeProjectId,
  isResidentProject,
  hostOffline,
  busyScopes,
  optExecSelectValue,
  optExecOptions,
  optModelValue,
  optModelOptions,
  optEffortValue,
  optEffortOptions,
  singleFixedEffort,
  effectiveCatalogs,
  channelById,
  effectiveOptHostId,
  renderRotationChain,
  onUpdateDisposalPolicy,
  onUpdateUiDisposalPolicy,
  onToggleProjectEnabled,
  onSynthesizeBench,
  onSelectExecutorRaw,
  onSelectModel,
  onSelectEffort,
  onSyncLiveModels,
  onSaveRoleExecutors,
  onRoleDraftDirtyChange,
  onOpenFoundationTab,
}: SelfOptPolicyAndModelsProps) {
  const projectConfig = selfOptStatus?.projectConfig ?? null;
  const anyPolicyBusy = Boolean(busyScopes.policySave);
  const cronExpr = projectConfig?.cronExpr || selfOptStatus?.automation?.cronExpr || '0 */6 * * *';
  const cronHint = formatCronHumanHint(cronExpr);

  const mountedRef = useRef(true);
  const synthInFlightRef = useRef(false);
  const toggleInFlightRef = useRef(false);
  const syncInFlightRef = useRef(false);
  const synthSeqRef = useRef(0);
  const toggleSeqRef = useRef(0);
  const syncSeqRef = useRef(0);
  const synthTimerRef = useRef<number | null>(null);
  const toggleTimerRef = useRef<number | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const latestPolicyBusyRef = useRef(anyPolicyBusy);
  const latestSyncBusyRef = useRef(busyScopes.syncModels);
  latestPolicyBusyRef.current = anyPolicyBusy;
  latestSyncBusyRef.current = busyScopes.syncModels;
  const prevPolicyBusyRef = useRef(anyPolicyBusy);
  const prevSyncBusyRef = useRef(busyScopes.syncModels);

  const clearGuardTimer = (timerRef: { current: number | null }) => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const resetGuard = (
    inFlightRef: { current: boolean },
    seqRef: { current: number },
    timerRef: { current: number | null },
  ) => {
    seqRef.current += 1;
    clearGuardTimer(timerRef);
    inFlightRef.current = false;
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resetGuard(synthInFlightRef, synthSeqRef, synthTimerRef);
      resetGuard(toggleInFlightRef, toggleSeqRef, toggleTimerRef);
      resetGuard(syncInFlightRef, syncSeqRef, syncTimerRef);
    };
  }, []);

  useEffect(() => {
    if (prevPolicyBusyRef.current && !anyPolicyBusy) {
      resetGuard(synthInFlightRef, synthSeqRef, synthTimerRef);
      resetGuard(toggleInFlightRef, toggleSeqRef, toggleTimerRef);
    }
    prevPolicyBusyRef.current = anyPolicyBusy;
  }, [anyPolicyBusy]);

  useEffect(() => {
    if (prevSyncBusyRef.current && !busyScopes.syncModels) {
      resetGuard(syncInFlightRef, syncSeqRef, syncTimerRef);
    }
    prevSyncBusyRef.current = busyScopes.syncModels;
  }, [busyScopes.syncModels]);

  useEffect(() => {
    resetGuard(synthInFlightRef, synthSeqRef, synthTimerRef);
    resetGuard(toggleInFlightRef, toggleSeqRef, toggleTimerRef);
    resetGuard(syncInFlightRef, syncSeqRef, syncTimerRef);
  }, [activeProjectId]);

  const runGuardedAction = (
    inFlightRef: { current: boolean },
    seqRef: { current: number },
    timerRef: { current: number | null },
    latestBusyRef: { current: boolean },
    disabled: boolean,
    fn: () => unknown,
  ) => {
    if (disabled || inFlightRef.current) return;
    clearGuardTimer(timerRef);
    const seq = ++seqRef.current;
    inFlightRef.current = true;
    let res: unknown;
    try {
      res = fn();
    } catch {
      if (seqRef.current === seq) {
        inFlightRef.current = false;
      }
      return;
    }
    if (
      res !== null &&
      (typeof res === 'object' || typeof res === 'function') &&
      typeof (res as PromiseLike<unknown>).then === 'function'
    ) {
      const release = () => {
        if (mountedRef.current && seqRef.current === seq) {
          inFlightRef.current = false;
        }
      };
      void Promise.resolve(res).then(release, release);
    } else if (typeof window !== 'undefined') {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current && seqRef.current === seq && !latestBusyRef.current) {
          inFlightRef.current = false;
        }
      }, 0);
    } else if (seqRef.current === seq) {
      inFlightRef.current = false;
    }
  };

  const synthDisabled = anyPolicyBusy || hostOffline || !activeProjectId;
  const synthReason = !activeProjectId
    ? '请先选择目标项目'
    : hostOffline
      ? '宿主机当前离线，暂不可扫描仓库热力图与验证命令'
      : anyPolicyBusy
        ? '策略操作进行中，请稍候…'
        : undefined;

  const toggleDisabled = anyPolicyBusy || !activeProjectId || !projectConfig;
  const toggleReason = !activeProjectId
    ? '请先选择目标项目'
    : !projectConfig
      ? '项目自优化配置尚未加载，请先初始化或刷新状态'
      : anyPolicyBusy
        ? '策略操作进行中，请稍候…'
        : undefined;

  const modelSelectDisabled = busyScopes.primaryModel || optModelOptions.length === 0;
  const modelSelectReason =
    optModelOptions.length === 0
      ? '当前执行器暂无可用模型，请先点击「刷新实时模型」'
      : busyScopes.primaryModel
        ? '正在保存主模型配置，请稍候…'
        : undefined;

  const effortSelectDisabled = busyScopes.primaryModel || singleFixedEffort;
  const effortSelectReason = singleFixedEffort
    ? '当前模型仅支持单一固定思考档位'
    : busyScopes.primaryModel
      ? '正在保存主模型配置，请稍候…'
      : undefined;

  const foundationTotal =
    selfOptStatus?.foundationDependency?.totalFoundationCount ??
    foundationStatus?.globalCounts?.total ??
    0;
  const foundationActive = foundationTotal > 0;

  return (
    <div className="cc-so-stack">
      {/* Card A: Project Policy, Schedule & Verify Commands */}
      <div className="cc-so-well">
        <div className="cc-so-flex-between">
          <div className="cc-so-flex-wrap">
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
              项目自优化策略与四重门禁基准
            </span>
            {projectConfig === null ? (
              <Badge tone="default">定时自优化：待加载配置</Badge>
            ) : (
              <Badge tone={projectConfig.enabled ? 'green' : 'default'}>
                {projectConfig.enabled ? '定时自优化：已开启' : '定时自优化：已暂停'}
              </Badge>
            )}
            {projectConfig === null ? (
              <Badge tone="default">合入策略：未配置</Badge>
            ) : (
              <Badge tone={projectConfig.disposalPolicy === 'review_card' ? 'purple' : 'green'}>
                {projectConfig.disposalPolicy === 'review_card'
                  ? '门禁通过后生成提案卡'
                  : '全绿自动合入主分支'}
              </Badge>
            )}
            <Badge tone="purple">
              周期 {cronExpr}{cronHint && cronHint !== cronExpr ? ` (${cronHint})` : ''}
            </Badge>
          </div>
          <div className="cc-so-flex-wrap">
            <DisabledHint disabled={synthDisabled} reason={synthReason}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                loading={busyScopes.policySave === 'synth-bench'}
                loadingLabel="合成基准中…"
                disabled={synthDisabled}
                onClick={() =>
                  runGuardedAction(
                    synthInFlightRef,
                    synthSeqRef,
                    synthTimerRef,
                    latestPolicyBusyRef,
                    synthDisabled,
                    onSynthesizeBench,
                  )
                }
              >
                合成热力图与不变量
              </Button>
            </DisabledHint>
            <DisabledHint disabled={toggleDisabled} reason={toggleReason}>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-pressed={projectConfig ? projectConfig.enabled : undefined}
                loading={busyScopes.policySave === 'toggle-proj-opt'}
                loadingLabel="切换中…"
                disabled={toggleDisabled}
                onClick={() =>
                  runGuardedAction(
                    toggleInFlightRef,
                    toggleSeqRef,
                    toggleTimerRef,
                    latestPolicyBusyRef,
                    toggleDisabled,
                    onToggleProjectEnabled,
                  )
                }
              >
                {projectConfig === null
                  ? '本项目自优化：待加载'
                  : projectConfig.enabled
                    ? '本项目自优化：已开启'
                    : '本项目自优化：已暂停'}
              </Button>
            </DisabledHint>
          </div>
        </div>

        <div className="cc-so-grid-selects">
          <div className="cc-so-stack" style={{ gap: 4 }}>
            <span className="cc-so-field-label">基础代码合入策略</span>
            <StudioSelect
              ariaLabel="选择项目自优化合入策略"
              value={projectConfig?.disposalPolicy ?? 'auto_merge_low_risk'}
              disabled={anyPolicyBusy || !activeProjectId}
              onChange={(val) => onUpdateDisposalPolicy(val as 'auto_merge_low_risk' | 'review_card')}
              options={[
                { value: 'auto_merge_low_risk', label: '全绿自动合入 (auto_merge_low_risk)' },
                { value: 'review_card', label: '门禁通过待人工确认 (review_card)' },
              ]}
            />
          </div>
          <div className="cc-so-stack" style={{ gap: 4 }}>
            <span className="cc-so-field-label">显性界面与交互变更策略</span>
            <StudioSelect
              ariaLabel="选择显性界面与交互变更合入策略"
              value={projectConfig?.uiDisposalPolicy ?? 'review_card'}
              disabled={anyPolicyBusy || !activeProjectId}
              onChange={(val) => onUpdateUiDisposalPolicy(val as 'auto_merge_low_risk' | 'review_card')}
              options={[
                { value: 'review_card', label: '显性 UI：生成预览确认卡 (推荐)' },
                { value: 'auto_merge_low_risk', label: '显性 UI：全绿直接自动合入' },
              ]}
            />
          </div>
        </div>

        {projectConfig && (
          <div className="cc-so-flex-wrap" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
            <span>门禁验证命令：</span>
            {projectConfig.verifyCommands.length > 0 ? (
              projectConfig.verifyCommands.map((cmd) => (
                <code key={cmd} className="mono cc-so-code-chip-panel">
                  {cmd}
                </code>
              ))
            ) : (
              <span>尚未配置（点「合成热力图与不变量」自动探测）</span>
            )}
            {projectConfig.hotspotSummary.topDirectories.slice(0, 3).map((h) => (
              <Badge key={h.path} tone="amber">
                热点 {h.path} ({h.fixCommits}修)
              </Badge>
            ))}
          </div>
        )}
      </div>

      {/* Card B: Executor Primary Model, Rotation Fallback Chain & 6-Role Overrides */}
      <div className="cc-so-well">
        <div className="cc-so-flex-between">
          <div className="cc-so-flex-wrap">
            <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--ink)' }}>
              {isResidentProject
                ? 'CC-AGENT 自优化管家模型'
                : `${projectName} 项目自优化执行模型`}
            </span>
            <Badge tone="blue">
              {isResidentProject ? '同步常驻会话与项目默认' : `项目独立作用域 · ${projectName}`}
            </Badge>
            <Badge tone="default">共 {optModelOptions.length} 个可选模型</Badge>
            <span style={{ fontSize: 11.5, color: 'var(--dim)' }}>
              主模型与备选链变更立即生效；下方 6 角色分配需点击保存按钮提交
            </span>
          </div>
          <DisabledHint disabled={busyScopes.syncModels} reason="正在同步实时模型目录，请稍候…">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              loading={busyScopes.syncModels}
              loadingLabel="同步模型中…"
              disabled={busyScopes.syncModels}
              onClick={() =>
                runGuardedAction(
                  syncInFlightRef,
                  syncSeqRef,
                  syncTimerRef,
                  latestSyncBusyRef,
                  busyScopes.syncModels,
                  onSyncLiveModels,
                )
              }
            >
              刷新实时模型
            </Button>
          </DisabledHint>
        </div>

        <div className="cc-so-grid-models">
          <div className="cc-so-stack" style={{ gap: 4 }}>
            <span className="cc-so-field-label">执行器 / 主机</span>
            <StudioSelect
              ariaLabel="选择 CC-AGENT 自优化管家执行器"
              value={optExecSelectValue}
              disabled={busyScopes.primaryModel}
              searchable
              searchPlaceholder="搜索主机、Antigravity、Codex、Droid 订阅…"
              onChange={onSelectExecutorRaw}
              options={optExecOptions}
            />
          </div>
          <div className="cc-so-stack" style={{ gap: 4 }}>
            <span className="cc-so-field-label">主模型</span>
            <DisabledHint disabled={modelSelectDisabled} reason={modelSelectReason}>
              <StudioSelect
                ariaLabel="选择 CC-AGENT 自优化管家模型"
                value={optModelValue}
                placeholder={
                  optModelOptions.length === 0 ? '暂无可用模型，请先刷新实时模型' : '请选择…'
                }
                disabled={modelSelectDisabled}
                searchable
                allowCustomValue
                searchPlaceholder="搜索模型 ID 或名称（支持直接输入新模型 ID）…"
                onChange={onSelectModel}
                options={optModelOptions}
              />
            </DisabledHint>
          </div>
          <div className="cc-so-stack" style={{ gap: 4 }}>
            <span className="cc-so-field-label">思考档位</span>
            <DisabledHint disabled={effortSelectDisabled} reason={effortSelectReason}>
              <StudioSelect
                ariaLabel="选择 CC-AGENT 自优化管家思考档位"
                value={optEffortValue}
                disabled={effortSelectDisabled}
                onChange={onSelectEffort}
                options={optEffortOptions}
              />
            </DisabledHint>
          </div>
        </div>

        {busyScopes.primaryModel && (
          <div className="cc-so-inline-status" role="status" aria-live="polite">
            正在保存主模型配置…
          </div>
        )}

        {renderRotationChain()}

        <RoleExecutorsOverridePanel
          roleExecutors={projectConfig?.roleExecutors}
          subOptions={optExecOptions}
          effectiveCatalogs={effectiveCatalogs}
          channelById={channelById}
          defaultHostId={effectiveOptHostId ?? ''}
          busy={busyScopes.roleExecutors}
          syncingModels={busyScopes.syncModels}
          onSyncModels={onSyncLiveModels}
          onDirtyChange={onRoleDraftDirtyChange}
          onSave={onSaveRoleExecutors}
        />
      </div>

      {/* Card C: System 1 Foundation Memory Link */}
      <div className="cc-so-panel">
        <div className="cc-so-flex-between">
          <div className="cc-so-flex-wrap" style={{ fontSize: 12, color: 'var(--dim)' }}>
            <Badge tone={foundationActive ? 'purple' : 'default'}>
              {foundationActive ? '底座驱动已连接' : '底座尚未沉淀记忆'}
            </Badge>
            <span>
              实时调用「自进化记忆底座」：个人风格{' '}
              <strong style={{ color: 'var(--ink)' }}>
                {selfOptStatus?.foundationDependency?.personaStyleCount ??
                  foundationStatus?.globalCounts?.personaStyle ??
                  0}
              </strong>{' '}
              · 人类表达转译{' '}
              <strong style={{ color: 'var(--ink)' }}>
                {selfOptStatus?.foundationDependency?.expressionDefectCount ??
                  foundationStatus?.globalCounts?.expressionDefect ??
                  0}
              </strong>{' '}
              · 工程盲区护栏{' '}
              <strong style={{ color: 'var(--ink)' }}>
                {selfOptStatus?.foundationDependency?.defectGuardrailCount ??
                  foundationStatus?.globalCounts?.defectGuardrail ??
                  0}
              </strong>{' '}
              · 待消化痛点物料{' '}
              <strong style={{ color: 'var(--ink)' }}>
                {selfOptStatus?.foundationDependency?.pendingCcAgentFrictionCount ?? 0}
              </strong>
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={onOpenFoundationTab}
          >
            {foundationActive ? '查看底座记忆 →' : '前往洗炼记忆底座 →'}
          </Button>
        </div>
      </div>
    </div>
  );
}
