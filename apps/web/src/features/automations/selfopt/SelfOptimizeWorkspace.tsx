import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Badge, Banner, Button, StudioSelect } from '../../../components/ui/primitives';
import type {
  BacklogDrainMode,
  CcAgentSelfOptimizationStatus,
  FoundationStatus,
  LearningItem,
  ModelChannelItem,
  OptimizationFindingSurface,
  ProjectFeatureDomainItem,
  ProjectFeatureNodeItem,
  ProjectOptimizationFindingItem,
  ProjectOptimizationRunItem,
  ResidentEvolutionStatus,
  RoleExecutorOverrides,
  StoredHarnessCatalogItem,
} from '../../../lib/api';
import { SelfOptActionInbox } from './SelfOptActionInbox';
import { SelfOptOnboardingCard } from './SelfOptOnboardingCard';
import { SelfOptPipelineAndHistory } from './SelfOptPipelineAndHistory';
import { SelfOptPolicyAndModels } from './SelfOptPolicyAndModels';
import { SelfOptProjectLearnings } from './SelfOptProjectLearnings';
import { SelfOptTreeAndBacklog } from './SelfOptTreeAndBacklog';
import {
  formatCronHumanHint,
  formatDateTimeSafe,
  scrollSecondaryModalBodyToTop,
  type SelfOptBusyScopes,
  type SelfOptSubView,
} from './types';

export interface SelfOptimizeWorkspaceProps {
  selfOptStatus: CcAgentSelfOptimizationStatus | null;
  residentStatus: ResidentEvolutionStatus | null;
  foundationStatus: FoundationStatus | null;
  learnings: LearningItem[];
  selectedOptProjectId: string;
  managedProjectOptions: Array<{ value: string; label: string }>;
  projectName: string;
  hostName: string | null;
  hostOffline: boolean;
  showHostInMeta: boolean;
  isResidentProject: boolean;
  optTaskMeta: ResidentEvolutionStatus['task'];
  boundOptHarness: string;
  boundOptModel: string;
  boundOptEffort: string;
  hasActiveOptRun: boolean;
  pollDegraded: boolean;
  pendingReviewRuns: ProjectOptimizationRunItem[];
  pendingApprovalRuns: ProjectOptimizationRunItem[];
  optimizationRuns: ProjectOptimizationRunItem[];
  optimizationFindings: ProjectOptimizationFindingItem[];
  // Local UI state
  subView: SelfOptSubView;
  onChangeSubView: (next: SelfOptSubView) => void;
  findingStatusFilter: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all';
  findingSurfaceFilter: 'all' | OptimizationFindingSurface;
  showAllFindings: boolean;
  optRunFilter: 'all' | 'ui_ux' | 'broad_discovery' | 'gate_failed';
  showAllOptRuns: boolean;
  selfOptFilter: 'all' | 'proposed' | 'project_rule' | 'project_skill';
  expandedDiffRunId: string | null;
  loadingDiffRunId: string | null;
  activeDiffSliceByRunId?: Record<string, string>;
  rejectNoteByRunId: Record<string, string>;
  showRejectNoteRunId: string | null;
  showHistoryRejectNoteRunId: string | null;
  quickFeedback: string;
  roleDraftDirty: boolean;
  busyScopes: SelfOptBusyScopes;
  // Executor props
  optExecSelectValue: string;
  optExecOptions: Array<{ value: string; label: string; group: string }>;
  optModelValue: string;
  optModelOptions: Array<{ value: string; label: string }>;
  optEffortValue: string;
  optEffortOptions: Array<{ value: string; label: string }>;
  singleFixedEffort: boolean;
  effectiveCatalogs: StoredHarnessCatalogItem[];
  channelById: Map<string, ModelChannelItem>;
  effectiveOptHostId: string | null;
  // Render helpers
  formatRunStatus: (status: string) => string;
  renderDiffBox: (runId: string) => ReactNode;
  renderRotationChain: () => ReactNode;
  renderArchiveButton: (item: LearningItem) => ReactNode;
  renderRevisionsSection: (item: LearningItem) => ReactNode;
  // Action handlers
  onSelectProject: (nextPid: string) => void;
  onRetryPoll: () => void;
  onOpenResidentSession: () => void;
  onRunPrimarySmartScan: () => void;
  onTriggerGlobalScan: () => void;
  onTriggerBroadDiscovery: () => Promise<void>;
  onRunFeatureTree: (opts?: { node?: ProjectFeatureNodeItem; domain?: ProjectFeatureDomainItem }) => Promise<void>;
  onSyncFeatureTree: () => Promise<void>;
  onRepairFindings: (findingIds: string[], auditDimensionSlug?: string | null) => Promise<void>;
  onUpdateFindingStatus: (finding: ProjectOptimizationFindingItem, nextStatus: 'open' | 'dismissed') => Promise<void>;
  onBatchUpdateFindingsStatus: (findingIds: string[], nextStatus: 'open' | 'dismissed') => Promise<boolean>;
  onDelegateAllFindings: (opts: { mode: BacklogDrainMode; maxConcurrency: number }) => Promise<void>;
  onPauseDelegateAllFindings: () => Promise<void>;
  onTriggerDimensionScan: (slug: string, title: string, index: number, total: number) => Promise<void>;
  onSandboxToolApproval: (approvalId: string, decision: 'allow_once' | 'deny', runId: string) => void;
  onDisposeRun: (run: ProjectOptimizationRunItem, action: 'merge' | 'discard', note?: string) => void;
  onToggleDiff: (runId: string) => void;
  onFocusDiffSlice?: (runId: string, sliceId: string) => void;
  onSetShowRejectNoteRunId: (runId: string | null) => void;
  onSetShowHistoryRejectNoteRunId: (runId: string | null) => void;
  onChangeRejectNote: (runId: string, value: string) => void;
  onChangeFindingStatusFilter: (next: 'open' | 'in_progress' | 'resolved' | 'dismissed' | 'all') => void;
  onChangeFindingSurfaceFilter: (next: 'all' | OptimizationFindingSurface) => void;
  onToggleShowAllFindings: () => void;
  onChangeOptRunFilter: (next: 'all' | 'ui_ux' | 'broad_discovery' | 'gate_failed') => void;
  onToggleShowAllOptRuns: () => void;
  onChangeSelfOptFilter: (next: 'all' | 'proposed' | 'project_rule' | 'project_skill') => void;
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
  onChangeQuickFeedback: (val: string) => void;
  onSubmitQuickFeedback: () => void;
  onApplyLearning: (item: LearningItem) => void;
  onBatchLearningAction: (ids: string[], action: 'apply' | 'archive') => Promise<boolean>;
  onOpenFoundationTab: () => void;
  onOpenTask: (taskId: string) => void;
}

export function SelfOptimizeWorkspace(props: SelfOptimizeWorkspaceProps) {
  const {
    selfOptStatus,
    residentStatus,
    learnings,
    selectedOptProjectId,
    managedProjectOptions,
    projectName,
    hostName,
    hostOffline,
    showHostInMeta,
    isResidentProject,
    optTaskMeta,
    boundOptHarness,
    boundOptModel,
    boundOptEffort,
    hasActiveOptRun,
    pollDegraded,
    pendingReviewRuns,
    pendingApprovalRuns,
    optimizationRuns,
    optimizationFindings,
    subView,
    onChangeSubView,
    roleDraftDirty,
    busyScopes,
  } = props;

  const [splitMenuOpen, setSplitMenuOpen] = useState(false);
  const [bypassOnboarding, setBypassOnboarding] = useState(false);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [pendingProjectSwitchId, setPendingProjectSwitchId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const splitRef = useRef<HTMLDivElement | null>(null);

  const isProvisioned = Boolean(selfOptStatus?.provisioned ?? residentStatus?.provisioned);
  const activeProjectId = selectedOptProjectId || selfOptStatus?.project?.id || null;
  const projectAutomation = selfOptStatus?.automation ?? residentStatus?.automation ?? null;
  const openFindingsCount =
    selfOptStatus?.findingsSummary?.open ??
    optimizationFindings.filter((f) => f.status === 'open').length;

  const projectLearnings = learnings.filter(
    (l) =>
      l.status !== 'archived' &&
      l.scope !== 'global' &&
      (!activeProjectId || !l.projectId || l.projectId === activeProjectId),
  );
  const proposedLearningsCount = projectLearnings.filter((l) => l.status === 'proposed').length;

  const activeRuns = optimizationRuns.filter(
    (r) => r.status === 'running' || r.status === 'verifying',
  );
  const activeRun = activeRuns[0];
  const drainState = selfOptStatus?.projectConfig?.backlogDrainState ?? null;
  const drainActive = Boolean(drainState?.active);

  // Genuine cold-start detection: unprovisioned with zero runs, findings, feature tree, and disabled config
  const isColdStart =
    !bypassOnboarding &&
    !isProvisioned &&
    optimizationRuns.length === 0 &&
    optimizationFindings.length === 0 &&
    !(selfOptStatus?.featureTree?.domains?.length) &&
    selfOptStatus?.projectConfig?.enabled === false;

  // Close Split CTA dropdown on Escape or outside click
  useEffect(() => {
    if (!splitMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setSplitMenuOpen(false);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      if (splitRef.current && !splitRef.current.contains(e.target as Node)) {
        setSplitMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [splitMenuOpen]);

  const sandboxBusy = Boolean(busyScopes.sandboxRun);
  const launchDisabled = sandboxBusy || hasActiveOptRun || hostOffline || !activeProjectId;
  const launchDisabledReason = hostOffline
    ? '宿主机当前离线，暂不可启动沙箱巡检'
    : hasActiveOptRun
      ? '单飞保护：已有隔离沙箱运行中，完成后可再次启动'
      : sandboxBusy
        ? '巡检启动中，请稍候…'
        : !activeProjectId
          ? '请先选择目标项目'
          : undefined;

  function handleRequestProjectChange(nextPid: string) {
    if (nextPid === selectedOptProjectId) return;
    if (roleDraftDirty) {
      setPendingProjectSwitchId(nextPid);
      return;
    }
    props.onSelectProject(nextPid);
  }

  function handleSwitchSubView(next: SelfOptSubView) {
    if (next === subView) return;
    onChangeSubView(next);
    scrollSecondaryModalBodyToTop(rootRef.current);
  }

  function handleJumpToProposal(runId: string) {
    setHighlightedRunId(runId);
    const el = document.getElementById(`so-proposal-${runId}`);
    if (el) {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    } else {
      scrollSecondaryModalBodyToTop(rootRef.current);
    }
    window.setTimeout(() => {
      setHighlightedRunId((prev) => (prev === runId ? null : prev));
    }, 2400);
  }

  function handleFocusLivePipeline() {
    if (subView !== 'overview') {
      onChangeSubView('overview');
    }
    window.setTimeout(() => {
      const el = document.getElementById('so-six-role-anchor');
      el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }, 40);
  }

  const cronExpr =
    selfOptStatus?.projectConfig?.cronExpr || projectAutomation?.cronExpr || '0 */6 * * *';
  const cronHint = formatCronHumanHint(cronExpr);

  if (isColdStart) {
    return (
      <div ref={rootRef} className="cc-so-root">
        <SelfOptOnboardingCard
          projectName={projectName}
          hostName={hostName}
          hostOffline={hostOffline}
          projectOptions={managedProjectOptions}
          selectedProjectId={activeProjectId ?? ''}
          disposalPolicy={selfOptStatus?.projectConfig?.disposalPolicy ?? 'review_card'}
          busyInit={busyScopes.openResident}
          busyDiscovery={busyScopes.sandboxRun === 'broad-discovery'}
          busyPolicy={Boolean(busyScopes.policySave)}
          onSelectProject={handleRequestProjectChange}
          onChangeDisposalPolicy={props.onUpdateDisposalPolicy}
          onBootstrapAndEnable={props.onOpenResidentSession}
          onRunReadonlyDiscovery={() => void props.onTriggerBroadDiscovery()}
          onOpenAdvancedWorkspace={() => setBypassOnboarding(true)}
        />
      </div>
    );
  }

  return (
    <div ref={rootRef} className="cc-so-root">
      {/* Compact Context Bar */}
      <div className="cc-so-context-bar" data-testid="self-opt-context-bar">
        <div className="cc-so-context-top">
          <div className="cc-so-context-identity">
            <div className="cc-so-context-title-row">
              <strong style={{ fontSize: 14, color: 'var(--ink)' }}>
                {isResidentProject
                  ? optTaskMeta?.title ?? 'CC-AGENT 问题反馈与自优化管家'
                  : `${projectName} 自优化控制台`}
              </strong>
              <Badge
                tone={
                  !isProvisioned
                    ? 'amber'
                    : hasActiveOptRun || optTaskMeta?.status === 'running'
                      ? 'purple'
                      : hostOffline || optTaskMeta?.status === 'failed'
                        ? 'amber'
                        : 'green'
                }
              >
                {!isProvisioned
                  ? '待初始化'
                  : hasActiveOptRun || optTaskMeta?.status === 'running'
                    ? '巡检修复运行中'
                    : hostOffline
                      ? '宿主机离线（只读）'
                      : optTaskMeta?.status === 'failed'
                        ? '上次唤醒异常（待自动恢复）'
                        : '常驻在线待命'}
              </Badge>
              <Badge tone={isResidentProject ? 'blue' : 'default'}>
                {isResidentProject ? 'System 2 · 构建于「自进化记忆底座」之上' : '通用项目隔离沙箱'}
              </Badge>
              {projectAutomation && (
                <Badge tone={projectAutomation.enabled ? 'purple' : 'default'}>
                  全局 {selfOptStatus?.auditDimensions?.length ?? 6} 维巡检 {cronExpr}
                  {cronHint && cronHint !== cronExpr ? ` · ${cronHint}` : ''}
                </Badge>
              )}
            </div>
            <div className="cc-so-context-meta">
              目标仓库：{projectName}
              {showHostInMeta && hostName ? ` (${hostName})` : ''} · 模型：
              <span className="mono">
                {optTaskMeta?.channelName ? `${optTaskMeta.channelName} · ` : ''}
                {boundOptHarness}/{boundOptModel} ({boundOptEffort})
              </span>
              {projectAutomation?.lastRunAt
                ? ` · 最近巡检：${formatDateTimeSafe(projectAutomation.lastRunAt)}`
                : ' · 尚未执行首次定时巡检'}
            </div>
          </div>

          <div className="cc-so-context-controls">
            {managedProjectOptions.length > 0 && (
              <div className="cc-so-project-picker">
                <StudioSelect
                  ariaLabel="选择自优化目标项目"
                  value={activeProjectId ?? ''}
                  disabled={sandboxBusy}
                  searchable
                  searchPlaceholder="搜索项目名称…"
                  onChange={handleRequestProjectChange}
                  options={managedProjectOptions}
                />
              </div>
            )}

            {/* Unified Split CTA */}
            <div ref={splitRef} className="cc-so-split-cta" data-testid="self-opt-split-cta">
              <Button
                type="button"
                size="sm"
                variant="primary"
                className="cc-so-split-main"
                data-tip={hasActiveOptRun ? '点击定位当前 6 角色实时流水线' : launchDisabled ? launchDisabledReason : undefined}
                loading={sandboxBusy}
                loadingLabel="启动中…"
                disabled={!hasActiveOptRun && launchDisabled}
                onClick={() => {
                  if (hasActiveOptRun) {
                    handleFocusLivePipeline();
                  } else {
                    props.onRunPrimarySmartScan();
                  }
                }}
              >
                {hasActiveOptRun ? '沙箱运行中 · 查看进度' : '一键启动巡检'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                className="cc-so-split-caret"
                aria-label="展开更多巡检模式"
                aria-expanded={splitMenuOpen}
                aria-haspopup="menu"
                onClick={() => setSplitMenuOpen((v) => !v)}
              >
                ▾
              </Button>

              {splitMenuOpen && (
                <div
                  className="cc-so-split-menu"
                  role="menu"
                  data-escape-trap="true"
                  data-testid="self-opt-split-menu"
                >
                  <button
                    type="button"
                    role="menuitem"
                    className="cc-so-split-item"
                    disabled={launchDisabled}
                    onClick={() => {
                      setSplitMenuOpen(false);
                      void props.onRunFeatureTree();
                    }}
                  >
                    <span className="cc-so-split-item-title">按功能树冷区自动巡检（6 角色沙箱）</span>
                    <span className="cc-so-split-item-desc">
                      {launchDisabled
                        ? launchDisabledReason
                        : '优先扫描未覆盖冷区与高报错节点，健康将秒停并置入 24h 冷却'}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="cc-so-split-item"
                    disabled={launchDisabled}
                    onClick={() => {
                      setSplitMenuOpen(false);
                      void props.onTriggerBroadDiscovery();
                    }}
                  >
                    <span className="cc-so-split-item-title">全仓深度扫描入池（只读不改代码）</span>
                    <span className="cc-so-split-item-desc">
                      {launchDisabled
                        ? launchDisabledReason
                        : '批量排查界面/Cloud/Host/边界缺陷并写入待优化问题池'}
                    </span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="cc-so-split-item"
                    disabled={launchDisabled}
                    onClick={() => {
                      setSplitMenuOpen(false);
                      props.onTriggerGlobalScan();
                    }}
                  >
                    <span className="cc-so-split-item-title">立即全局扫描优化（推进 6 维定时轮巡）</span>
                    <span className="cc-so-split-item-desc">
                      {launchDisabled
                        ? launchDisabledReason
                        : '触发云端周期巡检并推进当前 6 维架构审计游标'}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {isResidentProject && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                loading={busyScopes.openResident}
                loadingLabel="初始化中…"
                disabled={busyScopes.openResident}
                onClick={props.onOpenResidentSession}
              >
                {optTaskMeta ? '进入常驻反馈会话 →' : '立即初始化常驻会话'}
              </Button>
            )}
          </div>
        </div>

        {/* Unsaved Role Draft Project Switch Confirmation */}
        {pendingProjectSwitchId && (
          <Banner
            tone="amber"
            action={
              <div className="cc-so-flex-wrap">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setPendingProjectSwitchId(null)}
                >
                  留在当前项目
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="danger"
                  onClick={() => {
                    const target = pendingProjectSwitchId;
                    setPendingProjectSwitchId(null);
                    props.onRoleDraftDirtyChange(false);
                    props.onSelectProject(target);
                  }}
                >
                  放弃未保存修改并切换
                </Button>
              </div>
            }
          >
            当前项目的「6 角色模型分配」有未保存修改，切换项目将会丢弃这些草稿。
          </Banner>
        )}
      </div>

      {/* Honest Offline Host Banner */}
      {hostOffline && (
        <div data-testid="self-opt-offline-banner">
          <Banner tone="amber">
            宿主机 {hostName || '目标主机'} 当前离线：可只读查看已持久化快照 Diff、历史记录与项目规范；启动隔离沙箱与合入主分支已暂停保护，主机重连后自动恢复。
          </Banner>
        </div>
      )}

      {/* Honest Polling Degraded Recovery Banner */}
      {pollDegraded && hasActiveOptRun && (
        <Banner
          tone="amber"
          action={
            <Button type="button" size="sm" onClick={props.onRetryPoll}>
              立即重试同步
            </Button>
          }
        >
          实时进度轮询连续失败，当前展示可能滞后，点击右侧立即重新拉取最新流水线状态。
        </Banner>
      )}

      {/* Always-Top Action Inbox: Blocking Tool Approvals always visible; Full Review Proposals in overview & compact strip on other sub-views */}
      <SelfOptActionInbox
        pendingApprovalRuns={pendingApprovalRuns}
        pendingReviewRuns={pendingReviewRuns}
        compactReviewSummary={subView !== 'overview'}
        onExpandReviews={() => handleSwitchSubView('overview')}
        hostOffline={hostOffline}
        busyScopes={busyScopes}
        highlightedRunId={highlightedRunId}
        expandedDiffRunId={props.expandedDiffRunId}
        loadingDiffRunId={props.loadingDiffRunId}
        activeDiffSliceByRunId={props.activeDiffSliceByRunId}
        rejectNoteByRunId={props.rejectNoteByRunId}
        showRejectNoteRunId={props.showRejectNoteRunId}
        onSetShowRejectNoteRunId={props.onSetShowRejectNoteRunId}
        onChangeRejectNote={props.onChangeRejectNote}
        onToggleDiff={props.onToggleDiff}
        onFocusDiffSlice={props.onFocusDiffSlice}
        renderDiffBox={props.renderDiffBox}
        onSandboxToolApproval={props.onSandboxToolApproval}
        onDisposeRun={props.onDisposeRun}
        onOpenTask={props.onOpenTask}
      />

      {/* Compact Live Run Strip when viewing non-overview sub-views */}
      {hasActiveOptRun && activeRun && subView !== 'overview' && (
        <div className="cc-so-live-strip" data-testid="self-opt-live-strip">
          <div className="cc-so-flex-wrap">
            <Badge tone="purple">
              {activeRuns.length > 1
                ? `6-Agent 并行沙箱运行中 (${activeRuns.length} 路)`
                : '6-Agent 沙箱运行中'}
            </Badge>
            {drainActive && (
              <Badge tone="blue">
                {drainState?.mode === 'parallel'
                  ? `管家自动清池 · 并行 ${drainState.maxConcurrency} 路`
                  : '管家自动清池 · 串行'}
              </Badge>
            )}
            <strong style={{ fontSize: 12, color: 'var(--ink)' }}>
              {activeRuns.length > 1
                ? activeRuns.map((r) => r.featureNodeTitle || r.auditDimension).join(' / ')
                : activeRun.featureNodeTitle || activeRun.auditDimension}
            </strong>
            <code className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
              {activeRun.harness}/{activeRun.model}
            </code>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={handleFocusLivePipeline}
          >
            查看实时流水线 →
          </Button>
        </div>
      )}

      {/* 4 Sub-View Tabs */}
      <div className="cc-so-subtabs-bar">
        <div
          className="v3-segmented cc-so-subtabs"
          role="tablist"
          aria-label="自优化工作区子视图"
          data-testid="self-opt-subtabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'overview'}
            className={`cc-so-subtab-btn${subView === 'overview' ? ' active' : ''}`}
            onClick={() => handleSwitchSubView('overview')}
          >
            <span>运行与流水线</span>
            {hasActiveOptRun && <Badge tone="purple">运行中</Badge>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'explore'}
            className={`cc-so-subtab-btn${subView === 'explore' ? ' active' : ''}`}
            onClick={() => handleSwitchSubView('explore')}
          >
            <span>功能树与问题池</span>
            {drainActive && <Badge tone="blue">清池中</Badge>}
            {openFindingsCount > 0 && <Badge tone="purple">待修 {openFindingsCount}</Badge>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'config'}
            className={`cc-so-subtab-btn${subView === 'config' ? ' active' : ''}`}
            onClick={() => handleSwitchSubView('config')}
          >
            <span>策略与模型</span>
            {roleDraftDirty && <Badge tone="amber">未保存</Badge>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subView === 'learnings'}
            className={`cc-so-subtab-btn${subView === 'learnings' ? ' active' : ''}`}
            onClick={() => handleSwitchSubView('learnings')}
          >
            <span>规范与技能 ({projectLearnings.length})</span>
            {proposedLearningsCount > 0 && <Badge tone="amber">待审 {proposedLearningsCount}</Badge>}
          </button>
        </div>
      </div>

      {/* Sub-View 1: Overview — 6-Role Pipeline + Execution History + Quick Feedback */}
      {subView === 'overview' && (
        <SelfOptPipelineAndHistory
          selfOptStatus={selfOptStatus}
          projectName={projectName}
          isResidentProject={isResidentProject}
          hostOffline={hostOffline}
          hasActiveOptRun={hasActiveOptRun}
          pendingReviewRuns={pendingReviewRuns}
          optimizationRuns={optimizationRuns}
          optRunFilter={props.optRunFilter}
          showAllOptRuns={props.showAllOptRuns}
          expandedDiffRunId={props.expandedDiffRunId}
          loadingDiffRunId={props.loadingDiffRunId}
          rejectNoteByRunId={props.rejectNoteByRunId}
          showHistoryRejectNoteRunId={props.showHistoryRejectNoteRunId}
          quickFeedback={props.quickFeedback}
          busyScopes={busyScopes}
          optTaskId={optTaskMeta?.id ?? null}
          optTaskStatus={optTaskMeta?.status ?? null}
          formatRunStatus={props.formatRunStatus}
          onChangeOptRunFilter={props.onChangeOptRunFilter}
          onToggleShowAllOptRuns={props.onToggleShowAllOptRuns}
          onToggleDiff={props.onToggleDiff}
          renderDiffBox={props.renderDiffBox}
          onJumpToProposal={handleJumpToProposal}
          onSetShowHistoryRejectNoteRunId={props.onSetShowHistoryRejectNoteRunId}
          onChangeRejectNote={props.onChangeRejectNote}
          onDisposeRun={props.onDisposeRun}
          onChangeQuickFeedback={props.onChangeQuickFeedback}
          onSubmitQuickFeedback={props.onSubmitQuickFeedback}
          onOpenTask={props.onOpenTask}
          onOpenConfig={() => handleSwitchSubView('config')}
        />
      )}

      {/* Sub-View 2: Feature Tree + Findings Backlog + Collapsible 6 Dimensions */}
      {subView === 'explore' && (
        <SelfOptTreeAndBacklog
          selfOptStatus={selfOptStatus}
          latestRun={optimizationRuns[0] ?? null}
          optimizationFindings={optimizationFindings}
          findingStatusFilter={props.findingStatusFilter}
          findingSurfaceFilter={props.findingSurfaceFilter}
          showAllFindings={props.showAllFindings}
          hasActiveOptRun={hasActiveOptRun}
          activeRunningCount={activeRuns.length}
          hostOffline={hostOffline}
          activeProjectId={activeProjectId}
          busyScopes={busyScopes}
          onChangeFindingStatusFilter={props.onChangeFindingStatusFilter}
          onChangeFindingSurfaceFilter={props.onChangeFindingSurfaceFilter}
          onToggleShowAllFindings={props.onToggleShowAllFindings}
          onRunFeatureTree={props.onRunFeatureTree}
          onSyncFeatureTree={props.onSyncFeatureTree}
          onTriggerBroadDiscovery={props.onTriggerBroadDiscovery}
          onRepairFindings={props.onRepairFindings}
          onUpdateFindingStatus={props.onUpdateFindingStatus}
          onBatchUpdateFindingsStatus={props.onBatchUpdateFindingsStatus}
          onDelegateAllFindings={props.onDelegateAllFindings}
          onPauseDelegateAllFindings={props.onPauseDelegateAllFindings}
          onTriggerDimensionScan={props.onTriggerDimensionScan}
        />
      )}

      {/* Sub-View 3: Policy, Models, Rotation Chain, 6-Role Overrides & Foundation Link */}
      {subView === 'config' && (
        <SelfOptPolicyAndModels
          selfOptStatus={selfOptStatus}
          foundationStatus={props.foundationStatus}
          projectName={projectName}
          activeProjectId={activeProjectId}
          isResidentProject={isResidentProject}
          hostOffline={hostOffline}
          busyScopes={busyScopes}
          optExecSelectValue={props.optExecSelectValue}
          optExecOptions={props.optExecOptions}
          optModelValue={props.optModelValue}
          optModelOptions={props.optModelOptions}
          optEffortValue={props.optEffortValue}
          optEffortOptions={props.optEffortOptions}
          singleFixedEffort={props.singleFixedEffort}
          effectiveCatalogs={props.effectiveCatalogs}
          channelById={props.channelById}
          effectiveOptHostId={props.effectiveOptHostId}
          renderRotationChain={props.renderRotationChain}
          onUpdateDisposalPolicy={props.onUpdateDisposalPolicy}
          onUpdateUiDisposalPolicy={props.onUpdateUiDisposalPolicy}
          onToggleProjectEnabled={props.onToggleProjectEnabled}
          onSynthesizeBench={props.onSynthesizeBench}
          onSelectExecutorRaw={props.onSelectExecutorRaw}
          onSelectModel={props.onSelectModel}
          onSelectEffort={props.onSelectEffort}
          onSyncLiveModels={props.onSyncLiveModels}
          onSaveRoleExecutors={props.onSaveRoleExecutors}
          onRoleDraftDirtyChange={props.onRoleDraftDirtyChange}
          onOpenFoundationTab={props.onOpenFoundationTab}
        />
      )}

      {/* Sub-View 4: Project-Scoped Rules & Skills Library */}
      {subView === 'learnings' && (
        <SelfOptProjectLearnings
          learnings={learnings}
          currentProjectId={activeProjectId}
          currentProjectName={projectName}
          filter={props.selfOptFilter}
          busyScopes={busyScopes}
          onChangeFilter={props.onChangeSelfOptFilter}
          onApplyLearning={props.onApplyLearning}
          onBatchLearningAction={props.onBatchLearningAction}
          onOpenResidentSession={isResidentProject ? props.onOpenResidentSession : undefined}
          renderArchiveButton={props.renderArchiveButton}
          renderRevisionsSection={props.renderRevisionsSection}
        />
      )}
    </div>
  );
}
