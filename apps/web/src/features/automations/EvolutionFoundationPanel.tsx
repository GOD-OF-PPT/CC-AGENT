import type { HarnessKind } from '@cc-agent/protocol';
import { useMemo, useState, type ReactNode } from 'react';
import { Button, FieldHint, StatePanel, StudioSelect } from '../../components/ui/primitives';
import type {
  FoundationStatus,
  HostItem,
  LearningEpisodeItem,
  LearningItem,
  ModelChannelItem,
  ProjectItem,
  QuotaStateItem,
  ResidentEvolutionStatus,
  StoredHarnessCatalogItem,
} from '../../lib/api';
import {
  EFFORT_LABELS,
  formatModelOptionLabel,
  resolveChannelModels,
  resolveHarnessModels,
} from '../../lib/modelCatalog';
import { FoundationLearningsList, type FoundationFilter } from './selfopt/FoundationLearningsList';
import { formatDateTimeSafe } from './selfopt/types';
import {
  getAutomationRunDotTone,
  humanizeAutomationDiagnostic,
} from './automationDiagnostics';

const TASK_DOMAIN_LABELS: Record<string, string> = {
  ui_pwa: 'Web / 移动端 UI',
  backend_db: '后端 / 数据库',
  host_go: 'Go / 宿主机',
  devops_deploy: '部署 / 运维',
  arch_plan: '架构 / 规划',
  general: '通用研发',
};

const DEFAULT_EPISODE_PAGE_SIZE = 12;

export interface EvolutionFoundationPanelProps {
  learnings: LearningItem[];
  episodes: LearningEpisodeItem[];
  episodeCounts: { pending: number; distilled: number; skipped: number; total: number };
  foundationStatus: FoundationStatus | null;
  residentStatus: ResidentEvolutionStatus | null;
  projects: ProjectItem[];
  activeHosts: HostItem[];
  quotas: QuotaStateItem[];
  effectiveCatalogs: StoredHarnessCatalogItem[];
  channelById: Map<string, ModelChannelItem>;
  aiRefiningActive: boolean;
  evolutionBusy: string | null;
  selfOptLearningOpBusy: string | null;
  foundationFilter: FoundationFilter;
  onChangeFoundationFilter: (next: FoundationFilter) => void;
  foundExecMode: 'bind' | 'override';
  onChangeFoundExecMode: (next: 'bind' | 'override') => void;
  foundHarness: HarnessKind;
  foundChannelId: string | null;
  foundModel: string;
  foundEffort: string;
  foundSubSelectOptions: Array<{ value: string; label: string; group?: string }>;
  foundExecSelectValue: string;
  foundationHostId: string | null;
  onToggleAutoRefine: () => void;
  onRefineWithAi: () => void;
  onRunPipeline: () => void;
  onSyncLiveModels: (hostId: string | null, channelId: string | null) => void;
  onSelectFoundationExecutorRaw: (raw: string) => void;
  onApplyFoundationExecChange: (
    nextHarness: HarnessKind,
    nextChannelId: string | null,
    nextModel: string,
    nextEffort: string,
    overrideHostId?: string | null,
  ) => void;
  onPromoteCrossProject: () => void;
  onRecomputeRoutingPriors: () => void;
  onDistillNow: () => void;
  onApplySingleLearning: (item: LearningItem) => Promise<void>;
  onBatchLearningAction: (ids: string[], action: 'apply' | 'archive') => Promise<boolean>;
  renderRotationChain: () => ReactNode;
  renderArchiveButton: (item: LearningItem) => ReactNode;
  renderRevisionsSection: (item: LearningItem) => ReactNode;
  formatRunStatus: (status: string) => string;
}

export function EvolutionFoundationPanel({
  learnings,
  episodes,
  episodeCounts,
  foundationStatus,
  residentStatus,
  projects,
  activeHosts,
  quotas,
  effectiveCatalogs,
  channelById,
  aiRefiningActive,
  evolutionBusy,
  selfOptLearningOpBusy,
  foundationFilter,
  onChangeFoundationFilter,
  foundExecMode,
  onChangeFoundExecMode,
  foundHarness,
  foundChannelId,
  foundModel,
  foundEffort,
  foundSubSelectOptions,
  foundExecSelectValue,
  foundationHostId,
  onToggleAutoRefine,
  onRefineWithAi,
  onRunPipeline,
  onSyncLiveModels,
  onSelectFoundationExecutorRaw,
  onApplyFoundationExecChange,
  onPromoteCrossProject,
  onRecomputeRoutingPriors,
  onDistillNow,
  onApplySingleLearning,
  onBatchLearningAction,
  renderRotationChain,
  renderArchiveButton,
  renderRevisionsSection,
  formatRunStatus,
}: EvolutionFoundationPanelProps) {
  const [showAllEpisodes, setShowAllEpisodes] = useState(false);

  const globalActiveLearnings = useMemo(
    () => learnings.filter((l) => l.status !== 'archived' && l.scope === 'global'),
    [learnings],
  );
  const globalProposedCount = useMemo(
    () => globalActiveLearnings.filter((l) => l.status === 'proposed').length,
    [globalActiveLearnings],
  );

  const pendingRefineCount =
    foundationStatus?.aiRefinement?.pendingHighSignalCount ??
    residentStatus?.aiDistillation?.pendingHighSignalCount ??
    episodeCounts.pending;
  const totalEpisodes = episodeCounts.total || foundationStatus?.episodeCounts?.total || 0;
  const pendingEpisodes = episodeCounts.pending || foundationStatus?.episodeCounts?.pending || 0;

  const personaStyleCount =
    foundationStatus?.globalCounts?.personaStyle ??
    learnings.filter((l) => l.status === 'applied' && l.category === 'persona_style').length;
  const expressionDefectCount =
    foundationStatus?.globalCounts?.expressionDefect ??
    learnings.filter((l) => l.status === 'applied' && l.category === 'expression_defect').length;
  const defectGuardrailCount =
    foundationStatus?.globalCounts?.defectGuardrail ??
    learnings.filter((l) => l.status === 'applied' && l.category === 'defect_guardrail').length;
  const portableSkillCount =
    foundationStatus?.globalCounts?.portableSkill ??
    learnings.filter((l) => l.status === 'applied' && l.category === 'portable_skill').length;

  const activeCh = foundChannelId ? channelById.get(foundChannelId) : undefined;
  const resolvedCat = activeCh
    ? resolveChannelModels(activeCh, foundModel, effectiveCatalogs, foundationHostId)
    : resolveHarnessModels(effectiveCatalogs, foundationHostId, foundHarness, foundModel);
  const exactHostCat =
    !activeCh && foundationHostId
      ? effectiveCatalogs.find((c) => c.hostId === foundationHostId && c.harness === foundHarness)
      : undefined;
  const installedPeerHost =
    !activeCh && exactHostCat?.installed === false
      ? activeHosts.find(
          (h) =>
            h.id !== foundationHostId &&
            effectiveCatalogs.some((c) => c.hostId === h.id && c.harness === foundHarness && c.installed),
        )
      : undefined;

  const modelOptions = resolvedCat.models.map((m) => ({
    value: m.id,
    label: formatModelOptionLabel(m),
  }));
  if (foundModel && !modelOptions.some((o) => o.value === foundModel)) {
    modelOptions.unshift({ value: foundModel, label: `◎ ${foundModel}` });
  }
  const availableEfforts = resolvedCat.effortsForModel(foundModel || resolvedCat.defaultModel);
  const resolvedEfforts = availableEfforts.length > 0 ? availableEfforts : ['low', 'medium', 'high'];
  const singleFixedEffort = resolvedEfforts.length === 1;
  const effortOptions = resolvedEfforts.map((e) => ({
    value: e,
    label: singleFixedEffort ? `${EFFORT_LABELS[e] || e} (固定)` : EFFORT_LABELS[e] || e,
  }));

  const matchingQuota = quotas.find((q) => {
    if (foundationHostId && q.hostId !== foundationHostId) return false;
    if (foundChannelId) return q.modelKey === `channel:${foundChannelId}`;
    if (foundHarness === 'antigravity') {
      const poolKey = /(?:claude|gpt)/i.test(foundModel) ? 'claude-gpt-models' : 'gemini-models';
      return q.harness === 'antigravity' && q.modelKey === poolKey;
    }
    return q.harness === foundHarness && !q.modelKey.startsWith('channel:');
  });
  const selectedQuotaExhausted =
    Boolean(matchingQuota) &&
    (matchingQuota?.status === 'exhausted' || (matchingQuota?.usedPercent ?? 0) >= 95);

  const lastAiExecutor =
    foundationStatus?.aiRefinement?.lastExecutor ?? residentStatus?.aiDistillation?.lastExecutor ?? null;
  const lastAiStatus =
    foundationStatus?.aiRefinement?.lastStatus ?? residentStatus?.aiDistillation?.lastStatus ?? null;
  const lastAiRunAt =
    foundationStatus?.aiRefinement?.lastRunAt ?? residentStatus?.aiDistillation?.lastRunAt ?? null;
  const fallbacksCount = foundationStatus?.rotationChain?.fallbackExecutors?.length ?? 0;
  const primaryUnhealthy = foundationStatus?.rotationChain?.slots?.[0]?.healthy === false;
  const autoInjectCount =
    foundationStatus?.autoInjectedProjectCount ??
    projects.filter((p) => !p.id.startsWith('proj_chat_')).length;
  const visibleEpisodes = showAllEpisodes ? episodes : episodes.slice(0, DEFAULT_EPISODE_PAGE_SIZE);

  return (
    <div className="cc-so-root cc-auto-pane">
      <div className="cc-auto-split">
        {/* Left Bounded Sticky Category & Pipeline Rail (Proposal B · H15/H16/H17) */}
        <aside className="cc-auto-rail" aria-label="自进化记忆导航">
          <div className="cc-auto-rail-metrics">
            <span>待审批 {globalProposedCount}</span>
            <span>待洗炼 {pendingEpisodes}</span>
          </div>

          <div
            className="cc-auto-evo-nav"
            role="group"
            aria-label="筛选底座记忆分类"
          >
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationFilter === 'all'}
              onClick={() => onChangeFoundationFilter('all')}
            >
              <span>全部 ({globalActiveLearnings.length})</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationFilter === 'proposed'}
              onClick={() => onChangeFoundationFilter('proposed')}
            >
              <span>
                待审批 ({globalProposedCount})
                {globalProposedCount > 0 && (
                  <span className="cc-sr-only">
                    有 {globalProposedCount} 条 L5 自进化提案等待人工审批
                  </span>
                )}
              </span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationFilter === 'persona_style'}
              onClick={() => onChangeFoundationFilter('persona_style')}
            >
              <span>个人风格</span>
              <span className="cc-auto-num">{personaStyleCount}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationFilter === 'expression_defect'}
              onClick={() => onChangeFoundationFilter('expression_defect')}
            >
              <span>人类表达缺陷转译</span>
              <span className="cc-auto-num">{expressionDefectCount}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationFilter === 'defect_guardrail'}
              onClick={() => onChangeFoundationFilter('defect_guardrail')}
            >
              <span>盲区护栏</span>
              <span className="cc-auto-num">{defectGuardrailCount}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationFilter === 'portable_skill'}
              onClick={() => onChangeFoundationFilter('portable_skill')}
            >
              <span>跨项目技能</span>
              <span className="cc-auto-num">{portableSkillCount}</span>
            </Button>
          </div>

          <div className="cc-auto-evo-rail-footer">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-pressed={foundationStatus?.config?.autoRefineEnabled ?? true}
              disabled={Boolean(evolutionBusy)}
              onClick={onToggleAutoRefine}
            >
              {(foundationStatus?.config?.autoRefineEnabled ?? true)
                ? '自动后台洗炼：已开启'
                : '自动后台洗炼：已暂停'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              loading={evolutionBusy === 'run-pipeline'}
              loadingLabel="清洗洗炼中…"
              disabled={Boolean(evolutionBusy)}
              onClick={onRunPipeline}
            >
              运行历史清洗洗炼
            </Button>
          </div>
        </aside>

        {/* Right Primary Review Workspace: Header + H18 Single-Row Inline Disclosures + Learnings */}
        <div className="cc-auto-main">
          <div className="cc-auto-evo-top">
            <div style={{ minWidth: 0, flex: '1 1 240px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2 className="cc-auto-section-title">个人自进化记忆底座</h2>
                <span
                  className="cc-auto-signal-text"
                  data-tone={foundationStatus?.config?.hostOnline !== false ? 'ok' : 'ask'}
                >
                  {foundationStatus?.config?.hostName
                    ? `${foundationStatus.config.hostName} ${foundationStatus.config.hostOnline ? '在线' : '离线'}`
                    : '底座就绪'}
                </span>
                {foundationStatus?.automation && (
                  <span className="cc-auto-num mono">
                    {foundationStatus.automation.cronExpr}
                  </span>
                )}
              </div>
              <p className="cc-auto-section-sub">
                跨项目自动注入 {autoInjectCount} 个仓库
                {aiRefiningActive && lastAiExecutor
                  ? ` · AI 洗炼运行中 (${lastAiExecutor.harness}/${lastAiExecutor.model})`
                  : lastAiStatus === 'completed'
                    ? ` · 最近洗炼完成 ${formatDateTimeSafe(lastAiRunAt)}`
                    : lastAiStatus === 'failed'
                      ? ' · 最近洗炼异常（待洗炼物料已保留）'
                      : ''}
                {lastAiExecutor?.usedFallback && lastAiExecutor.fallbackReason
                  ? ` · ${lastAiExecutor.fallbackReason}`
                  : ''}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="primary"
              loading={evolutionBusy === 'refine-ai'}
              loadingLabel="派发 AI 洗炼…"
              disabled={Boolean(evolutionBusy) || aiRefiningActive}
              onClick={onRefineWithAi}
            >
              AI 模型洗炼{pendingRefineCount > 0 ? ` (${pendingRefineCount})` : ''}
            </Button>
          </div>

          {/* H18: Consolidated Quiet Borderless Inline Disclosure Row (0 stacked boxed <details>) */}
          <div className="cc-auto-inline-strip" aria-label="底座进阶配置与运行流">
            <details className="cc-auto-inline-disclosure">
              <summary>
                自进化底座洗炼模型与轮转链（{foundHarness}/{foundModel || resolvedCat.defaultModel} ·{' '}
                {fallbacksCount} 备选{primaryUnhealthy ? ' · 主池告急' : ''}）
              </summary>
              <div className="cc-auto-inline-body">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <span className="cc-auto-num">
                    共 {modelOptions.length} 个可选模型 ·{' '}
                    {foundExecMode === 'bind'
                      ? '持久化绑定底座，配额耗尽自动轮转兜底'
                      : '仅对下次洗炼临时生效，不改动底座绑定'}
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={evolutionBusy === 'sync-live-models'}
                      loadingLabel="同步模型中…"
                      disabled={Boolean(evolutionBusy)}
                      onClick={() => onSyncLiveModels(foundationHostId, foundChannelId)}
                    >
                      刷新实时模型
                    </Button>
                    <div
                      className="v3-segmented cc-so-subtabs"
                      role="group"
                      aria-label="底座洗炼模型生效模式"
                    >
                      <button
                        type="button"
                        className={foundExecMode === 'bind' ? 'active' : ''}
                        aria-pressed={foundExecMode === 'bind'}
                        onClick={() => onChangeFoundExecMode('bind')}
                      >
                        持久化绑定底座
                      </button>
                      <button
                        type="button"
                        className={foundExecMode === 'override' ? 'active' : ''}
                        aria-pressed={foundExecMode === 'override'}
                        onClick={() => onChangeFoundExecMode('override')}
                      >
                        仅本次临时改选
                      </button>
                    </div>
                  </div>
                </div>

                <div className="cc-auto-form-grid">
                  {activeHosts.length > 1 && (
                    <StudioSelect
                      ariaLabel="选择自进化底座运行宿主机"
                      value={foundationHostId ?? ''}
                      disabled={evolutionBusy === 'update-foundation-primary'}
                      onChange={(nextHostId) =>
                        onApplyFoundationExecChange(
                          foundHarness,
                          foundChannelId,
                          foundModel || resolvedCat.defaultModel,
                          foundEffort,
                          nextHostId || null,
                        )
                      }
                      options={activeHosts.map((h) => ({
                        value: h.id,
                        label: `${h.name}${h.online ? ' · 在线' : ' · 离线'}`,
                      }))}
                    />
                  )}
                  <StudioSelect
                    ariaLabel="选择自进化底座洗炼执行器"
                    value={foundExecSelectValue}
                    disabled={evolutionBusy === 'update-foundation-primary'}
                    searchable
                    searchPlaceholder="搜索主机、Antigravity、Codex、Droid 订阅…"
                    onChange={onSelectFoundationExecutorRaw}
                    options={foundSubSelectOptions}
                  />
                  <StudioSelect
                    ariaLabel="选择自进化底座洗炼模型"
                    value={foundModel || resolvedCat.defaultModel}
                    disabled={evolutionBusy === 'update-foundation-primary' || modelOptions.length === 0}
                    searchable
                    allowCustomValue
                    searchPlaceholder="搜索模型 ID 或名称（支持直接输入新模型 ID）…"
                    onChange={(nextModel) => {
                      const effList = resolvedCat.effortsForModel(nextModel);
                      const nextEff = effList.includes(foundEffort)
                        ? foundEffort
                        : effList.includes('high')
                          ? 'high'
                          : effList[effList.length - 1] || 'high';
                      onApplyFoundationExecChange(foundHarness, foundChannelId, nextModel, nextEff);
                    }}
                    options={modelOptions}
                  />
                  <StudioSelect
                    ariaLabel="选择自进化底座洗炼思考档位"
                    value={
                      effortOptions.some((o) => o.value === foundEffort)
                        ? foundEffort
                        : effortOptions[0]?.value || 'high'
                    }
                    disabled={evolutionBusy === 'update-foundation-primary' || singleFixedEffort}
                    onChange={(nextEffort) =>
                      onApplyFoundationExecChange(
                        foundHarness,
                        foundChannelId,
                        foundModel || resolvedCat.defaultModel,
                        nextEffort,
                      )
                    }
                    options={effortOptions}
                  />
                </div>

                {installedPeerHost && (
                  <FieldHint tone="warn">
                    <span>
                      当前宿主机未安装 {foundHarness.toUpperCase()} CLI，但 {installedPeerHost.name}{' '}
                      {installedPeerHost.online ? '在线且已安装' : '已安装'}。
                    </span>{' '}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(evolutionBusy)}
                      onClick={() =>
                        onApplyFoundationExecChange(
                          foundHarness,
                          foundChannelId,
                          foundModel || resolvedCat.defaultModel,
                          foundEffort,
                          installedPeerHost.id,
                        )
                      }
                    >
                      切换宿主机至 {installedPeerHost.name}
                    </Button>
                  </FieldHint>
                )}

                {selectedQuotaExhausted && (
                  <FieldHint>
                    当前所选订阅配额已满（{Math.round(matchingQuota?.usedPercent ?? 100)}%），触发 AI 洗炼时将按下方轮转备选链自动切换兜底，不改动主绑定配置。
                  </FieldHint>
                )}

                {renderRotationChain()}
              </div>
            </details>

            <details className="cc-auto-inline-disclosure">
              <summary>
                首轮核心槽位 {foundationStatus?.slotBudget?.turn1CoreUsed ?? 0}/
                {foundationStatus?.slotBudget?.turn1CoreMax ?? 14} 与路由先验（
                {foundationStatus?.routingPriors?.length ?? 0} 项）
              </summary>
              <div className="cc-auto-inline-body">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <span className="cc-auto-num">
                    领域动态挂载 {foundationStatus?.slotBudget?.domainTriggeredCount ?? 0} · 按需全局技能{' '}
                    {foundationStatus?.slotBudget?.onDemandSkillCount ?? 0} · 全项目自动注入（{autoInjectCount} 个仓库，宿主机{' '}
                    <code className="mono">~/.agents/</code> 实时同步）
                  </span>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={evolutionBusy === 'promote-cross'}
                      loadingLabel="扫描晋升中…"
                      disabled={Boolean(evolutionBusy)}
                      onClick={onPromoteCrossProject}
                    >
                      跨项目共性晋升
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      loading={evolutionBusy === 'recompute-routing'}
                      loadingLabel="重算中…"
                      disabled={Boolean(evolutionBusy)}
                      onClick={onRecomputeRoutingPriors}
                    >
                      刷新跨引擎胜率
                    </Button>
                  </div>
                </div>

                {(foundationStatus?.routingPriors?.length ?? 0) > 0 && (
                  <div className="cc-auto-prior-grid">
                    {foundationStatus!.routingPriors!.slice(0, 6).map((rp) => (
                      <div key={rp.id} className="cc-auto-prior-item">
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                          <strong>{TASK_DOMAIN_LABELS[rp.taskDomain] || rp.taskDomain}</strong>
                          <span className="cc-auto-num">综合 {Math.round(rp.compositeScore * 100)}%</span>
                        </div>
                        <span className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--text-2)' }}>
                          {rp.channelName ? `${rp.channelName} · ` : ''}
                          {rp.harness}/{rp.model}
                        </span>
                        <span className="cc-auto-num">
                          样本 {rp.sampleCount} · 一次通过 {Math.round(rp.oneShotSuccessRate * 100)}% · 救场胜率{' '}
                          {Math.round(rp.switchInWinRate * 100)}%
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>

            <details className="cc-auto-inline-disclosure">
              <summary>
                洗炼记录与日常物料流（{totalEpisodes} 物料 · {pendingEpisodes} 待洗炼）
              </summary>
              <div className="cc-auto-inline-body">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                  <span className="cc-auto-num">
                    近期底座定时洗炼记录（累计调度 {foundationStatus?.automation?.runCount ?? 0} 次）
                  </span>
                  {pendingEpisodes > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      loading={evolutionBusy === 'distill-now'}
                      loadingLabel="归并中…"
                      disabled={Boolean(evolutionBusy)}
                      onClick={onDistillNow}
                    >
                      快速规则归并 ({pendingEpisodes})
                    </Button>
                  )}
                </div>

                {(foundationStatus?.recentRuns?.length ?? 0) > 0 && (
                  <div className="cc-auto-run-list">
                    {foundationStatus!.recentRuns!.slice(0, 4).map((run) => {
                      const diag = humanizeAutomationDiagnostic(run.note, formatRunStatus(run.status));
                      const dotTone = getAutomationRunDotTone(run.status);
                      return (
                        <div key={run.id} className="cc-auto-run-row">
                          <span className="cc-auto-dot-col" aria-hidden="true">
                            <span className="cc-auto-dot" data-tone={dotTone} />
                          </span>
                          <div className="cc-auto-run-body">
                            <div className="cc-auto-run-top">
                              <span className="cc-auto-run-title">{diag.headline}</span>
                              <span className="cc-auto-num mono">{formatDateTimeSafe(run.triggeredAt)}</span>
                            </div>
                            {diag.rawDiagnostic && (
                              <div className="cc-auto-run-sub">
                                <details className="cc-auto-inline-disclosure">
                                  <summary>诊断详情</summary>
                                  <div className="cc-auto-inline-body">
                                    <pre className="cc-auto-diag-pre mono" data-visual-diagnostic="1">
                                      {diag.rawDiagnostic}
                                    </pre>
                                  </div>
                                </details>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {episodes.length === 0 ? (
                  <StatePanel
                    variant="empty"
                    compact
                    title="暂无已采集操作物料"
                    description="点击左侧「运行历史清洗洗炼」导入历史对话，或继续日常开发即自动积累。"
                  />
                ) : (
                  <>
                    <div className="cc-auto-run-list">
                      {visibleEpisodes.map((ep) => {
                        const clean = humanizeAutomationDiagnostic(ep.userExcerpt, ep.signalType);
                        return (
                          <div key={ep.id} className="cc-auto-run-row">
                            <span className="cc-auto-dot-col" aria-hidden="true">
                              <span
                                className="cc-auto-dot"
                                data-tone={
                                  ep.status === 'pending'
                                    ? 'ask'
                                    : ep.status === 'distilled'
                                      ? 'ok'
                                      : 'soft'
                                }
                              />
                            </span>
                            <div className="cc-auto-run-body">
                              <div className="cc-auto-run-top">
                                <span className="cc-auto-run-title">{clean.headline}</span>
                                <span className="cc-auto-num">
                                  {ep.scopeHint === 'global' ? '全局信号' : '项目信号'} ·{' '}
                                  {ep.status === 'distilled'
                                    ? '已转化为记忆'
                                    : ep.status === 'skipped'
                                      ? '已跳过'
                                      : '待洗炼'}
                                </span>
                              </div>
                              {clean.rawDiagnostic && (
                                <div className="cc-auto-run-sub">
                                  <details className="cc-auto-inline-disclosure">
                                    <summary>原始物料详情</summary>
                                    <div className="cc-auto-inline-body">
                                      <pre className="cc-auto-diag-pre mono" data-visual-diagnostic="1">
                                        {clean.rawDiagnostic}
                                      </pre>
                                    </div>
                                  </details>
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {episodes.length > DEFAULT_EPISODE_PAGE_SIZE && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-expanded={showAllEpisodes}
                        onClick={() => setShowAllEpisodes((v) => !v)}
                      >
                        {showAllEpisodes ? '收起物料' : `展开全部物料 (${episodes.length})`}
                      </Button>
                    )}
                  </>
                )}
              </div>
            </details>
          </div>

          {/* Primary Content Immediately Visible on First Screen: Foundation Learnings Review List */}
          <FoundationLearningsList
            learnings={learnings}
            filter={foundationFilter}
            busyKey={
              evolutionBusy ?? (selfOptLearningOpBusy ? `selfopt:${selfOptLearningOpBusy}` : null)
            }
            hideFilterBar
            onChangeFilter={onChangeFoundationFilter}
            onApplySingle={onApplySingleLearning}
            onBatchAction={onBatchLearningAction}
            renderArchiveButton={renderArchiveButton}
            renderRevisionsSection={renderRevisionsSection}
          />
        </div>
      </div>
    </div>
  );
}
