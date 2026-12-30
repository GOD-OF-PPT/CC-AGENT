import { useEffect, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { Button, StatePanel } from '../../../components/ui/primitives';
import {
  SelfOptimizeWorkspace,
  type SelfOptimizeWorkspaceProps,
} from '../../../features/automations/selfopt/SelfOptimizeWorkspace';
import './self-optimize-fixture.css';
import { EMPTY_SELF_OPT_BUSY, formatOptRunStatus } from '../../../features/automations/selfopt/types';
import type { BacklogDrainStateItem, LearningItem, ProjectOptimizationFindingItem } from '../../../lib/api';
import {
  approval,
  drain,
  findings,
  history,
  learnings,
  live,
  review,
  secondReview,
  settledOverviewRuns,
  statusSeed,
  stressDrain,
  stressFeatureTree,
  stressLearnings,
  stressReviews,
} from './selfOptimizeFixtureData';

type Props = SelfOptimizeWorkspaceProps;

export interface SelfOptimizeScenario {
  id: string;
  title: string;
  view?: Props['subView'];
  empty?: boolean;
  cold?: boolean;
  active?: boolean;
  approving?: boolean;
  offline?: boolean;
  degraded?: boolean;
  busy?: boolean;
  dirty?: boolean;
  draining?: boolean;
  paused?: boolean;
  denseRun?: boolean;
  noTree?: boolean;
  gateFailed?: boolean;
  diff?: 'loading' | 'ready' | 'failed';
  reject?: 'inbox' | 'history';
  findingStatus?: Props['findingStatusFilter'];
  pending?: boolean;
  startWith?: 'filters' | 'tree';
  highEntropy?: boolean;
  settledHighEntropy?: boolean;
}

export const scenarios: SelfOptimizeScenario[] = [
  { id: 'overview', title: '就绪 · 验收收件箱与历史' },
  { id: 'explore', title: '就绪 · 问题池与功能树', view: 'explore' },
  { id: 'policy', title: '就绪 · 调度与六角色模型', view: 'config' },
  { id: 'learnings', title: '就绪 · 规则与技能', view: 'learnings' },
  { id: 'onboarding', title: '空态 · 未初始化', cold: true, empty: true },
  { id: 'empty', title: '空态 · 问题池与功能树', view: 'explore', empty: true, noTree: true },
  { id: 'empty-learnings', title: '空态 · 项目规则', view: 'learnings', empty: true },
  { id: 'loading', title: '加载 · 验收 Diff', diff: 'loading' },
  { id: 'optimistic', title: '提交中 · 验收合入', pending: true },
  { id: 'offline', title: '离线 · 工作区只读', view: 'explore', offline: true },
  { id: 'recoverable', title: '可恢复错误 · 轮询降级与 Diff 重试', degraded: true, diff: 'failed', active: true },
  { id: 'disabled', title: '禁用 · 沙箱单飞锁', view: 'explore', active: true },
  { id: 'approval', title: '实时 · 沙箱提权审批', active: true, approving: true },
  { id: 'live', title: '实时 · 六角色与并行分片', active: true },
  { id: 'draining', title: '实时 · 清池并发与暂停', view: 'explore', draining: true },
  { id: 'drain-paused', title: '阻塞 · 待确认满三项', view: 'explore', paused: true },
  { id: 'dense-run', title: '拥挤数据 · 功能树分叉与清池等待', view: 'explore', paused: true, denseRun: true },
  { id: 'diff', title: '详情 · 变更与分片', diff: 'ready' },
  { id: 'reject', title: '详情 · 退回说明', reject: 'inbox' },
  { id: 'history-reject', title: '详情 · 历史退回', reject: 'history' },
  { id: 'gate-failed', title: '历史 · 门禁失败', gateFailed: true },
  { id: 'dirty', title: '表单 · 六角色未保存', view: 'config', dirty: true },
  { id: 'syncing', title: '加载 · 模型同步中', view: 'config', busy: true },
  { id: 'dismissed', title: '分拣 · 已忽略条目与重开', view: 'explore', findingStatus: 'dismissed' },
  { id: 'stress-overview', title: '高熵压力 · 长错误摘要与 8/8 分片快照', view: 'overview', highEntropy: true },
  { id: 'settled-overview', title: '高熵稳态 · 已合入快照与多维运行记录', view: 'overview', settledHighEntropy: true },
  { id: 'stress-learnings', title: '高熵审阅 · 16 条长规范提案与跨项目筛选', view: 'learnings', highEntropy: true },
  { id: 'stress-explore', title: '高熵压力 · 分叉徽章与清池上限双栏防撞', view: 'explore', highEntropy: true },
];

const projectId = 'proj_cc';
const projects = [
  { value: projectId, label: 'CC-AGENT' },
  { value: 'proj_pay', label: 'payments-service' },
];
const engines = [
  { value: 'host:host_mac::builtin:codex', label: 'Codex', group: 'MacBook-Pro' },
  { value: 'host:host_mac::builtin:claude', label: 'Claude Code', group: 'MacBook-Pro' },
];
const models = [{ value: 'gpt-5.4', label: 'gpt-5.4' }, { value: 'gpt-5.3-codex', label: 'gpt-5.3-codex' }];
const efforts = [{ value: 'high', label: '高' }, { value: 'medium', label: '中' }];
const diffFiles = [
  { slice: 'S-1', name: 'SelfOptTreeAndBacklog.tsx', removed: 'renderFiltersInline()', added: 'renderFilterDisclosure()' },
  { slice: 'S-2', name: 'self-optimize.css', removed: 'min-height: var(--hit-sm);', added: 'min-height: var(--hit-touch);' },
];

const denseTree = statusSeed.featureTree && {
  ...statusSeed.featureTree,
  summary: {
    ...statusSeed.featureTree.summary,
    totalNodes: 48,
    coveredNodes: 30,
    coveragePercent: 63,
    totalMicroSpecs: 48,
    verifiedMicroSpecs: 19,
    unscannedNodes: 18,
    healthyCooldownNodes: 2,
    needsAttentionNodes: 28,
    recommendedNextNodeTitle: 'Worktree 远端基线五态无损对齐与 Windows NTFS Junction 安全解绑',
    recommendedReason: '真实报错与纠偏信号 2 条，待修问题 6 项，节点待优化',
  },
};

export function SelfOptimizeFixture({
  scenario,
  children = (props) => <SelfOptimizeWorkspace {...props} />,
}: {
  scenario: SelfOptimizeScenario;
  children?: (props: Props) => ReactNode;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<Props['subView']>(scenario.view ?? 'overview');
  const [selectedProject, setSelectedProject] = useState(projectId);
  const [work, setWork] = useState<ProjectOptimizationFindingItem[]>(scenario.empty ? [] : findings);
  const [runHistory, setRunHistory] = useState(
    scenario.empty ? [] : scenario.settledHighEntropy ? settledOverviewRuns : history,
  );
  const layoutReview = scenario.denseRun
    ? { ...review, baselineSync: { status: 'diverged' as const, localAhead: 30, remoteAhead: 48 } }
    : review;
  const [reviews, setReviews] = useState(
    scenario.empty || scenario.gateFailed || scenario.settledHighEntropy
      ? []
      : scenario.highEntropy
        ? stressReviews
        : scenario.paused
          ? [layoutReview, secondReview, { ...secondReview, id: 'review-model', summary: '六角色表单标签对齐' }]
          : [layoutReview, secondReview],
  );
  const [currentRun, setCurrentRun] = useState(scenario.approving ? approval : scenario.active ? live : null);
  const [rules, setRules] = useState<LearningItem[]>(
    scenario.empty ? [] : scenario.highEntropy ? stressLearnings : learnings,
  );
  const [drainState, setDrainState] = useState<BacklogDrainStateItem | null>(
    scenario.highEntropy
      ? stressDrain
      : scenario.denseRun
        ? {
            ...drain,
            active: true,
            pausedReason: 'review_backlog_cap',
            pausedNote: '已有 3 个待确认合入提案等待审查，请先合入或驳回任一提案，管家将自动继续清池。',
            currentBatchIndex: 24,
            totalPlannedBatches: 30,
            batchSize: 50,
            processedRunsCount: 24,
            resolvedCount: 8,
            reviewReadyCount: 22,
          }
        : scenario.draining
          ? drain
          : scenario.paused
            ? { ...drain, active: false, reviewReadyCount: 3, pausedReason: 'review_backlog_cap' as const }
            : null,
  );
  const [config, setConfig] = useState<NonNullable<typeof statusSeed.projectConfig>>({
    ...statusSeed.projectConfig!,
    enabled: !scenario.cold,
    ...(scenario.highEntropy || scenario.settledHighEntropy
      ? {
          updatedAt: '2026-12-30T17:00:00Z',
          roleExecutors: {
            scanner: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'high' },
            architect: { hostId: 'host_mac', harness: 'antigravity', channelId: null, model: 'gemini-4-carbon', effort: 'high' },
            implementer: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'high' },
            reviewer: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'high' },
            tester: { hostId: 'host_mac', harness: 'droid', channelId: null, model: 'deepseek-v4.1-flash-1214', effort: 'high' },
            evolver: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-6.2-sol', effort: 'high' },
          },
        }
      : {
          roleExecutors: {
            scanner: { hostId: 'host_mac', harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' },
          },
        }),
  });
  const [initialized, setInitialized] = useState(!scenario.cold);
  const [tree, setTree] = useState(
    scenario.cold || scenario.noTree
      ? null
      : scenario.highEntropy
        ? stressFeatureTree
        : scenario.denseRun
          ? denseTree
          : statusSeed.featureTree,
  );
  const [degraded, setDegraded] = useState(Boolean(scenario.degraded));
  const [findingStatus, setFindingStatus] = useState<Props['findingStatusFilter']>(scenario.findingStatus ?? 'open');
  const [surface, setSurface] = useState<Props['findingSurfaceFilter']>('all');
  const [allFindings, setAllFindings] = useState(false);
  const [runFilter, setRunFilter] = useState<Props['optRunFilter']>('all');
  const [allRuns, setAllRuns] = useState(false);
  const [ruleFilter, setRuleFilter] = useState<Props['selfOptFilter']>('all');
  const [diff, setDiff] = useState<string | null>(scenario.diff ? review.id : null);
  const [diffState, setDiffState] = useState(scenario.diff);
  const [slices, setSlices] = useState<Record<string, string>>({});
  const [reject, setReject] = useState<string | null>(scenario.reject === 'inbox' ? review.id : null);
  const [historyReject, setHistoryReject] = useState<string | null>(scenario.reject === 'history' ? review.id : null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState('');
  const [dirty, setDirty] = useState(false);
  const [engine, setEngine] = useState(engines[0].value);
  const [model, setModel] = useState(models[0].value);
  const [effort, setEffort] = useState(efforts[0].value);
  const [busy, setBusy] = useState({
    ...EMPTY_SELF_OPT_BUSY,
    disposeRun: scenario.pending ? review.id : null,
    syncModels: Boolean(scenario.busy),
  });
  const [activity, setActivity] = useState('');
  const [revision, setRevision] = useState<string | null>(null);
  const [archive, setArchive] = useState<string | null>(null);

  useEffect(() => {
    if (!busy.disposeRun || scenario.pending) return;
    const timer = window.setTimeout(() => setBusy((previous) => ({ ...previous, disposeRun: null })), 350);
    return () => window.clearTimeout(timer);
  }, [busy.disposeRun, scenario.pending]);

  useEffect(() => {
    if (!scenario.startWith) return;
    const selector = scenario.startWith === 'tree' ? '.cc-so-tree-toggle' : '.cc-so-filter-toggle';
    const timer = window.setTimeout(() => {
      const toggle = stageRef.current?.querySelector<HTMLButtonElement>(selector);
      if (toggle?.getClientRects().length && toggle.getAttribute('aria-expanded') === 'false') {
        flushSync(() => toggle.click());
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [scenario.startWith]);

  useEffect(() => {
    if (!scenario.dirty && !scenario.busy) return;
    const timer = window.setTimeout(() => {
      const panel = stageRef.current?.querySelector('[data-testid="optimization-role-executors"]');
      const toggle = panel?.querySelector<HTMLButtonElement>('button[aria-expanded="false"]');
      if (toggle) flushSync(() => toggle.click());
      if (scenario.dirty) {
        const reset = [...(panel?.querySelectorAll<HTMLButtonElement>('[data-testid="role-executor-row-scanner"] button') ?? [])]
          .find((button) => button.textContent?.trim() === '恢复继承');
        if (reset) flushSync(() => reset.click());
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [scenario.dirty, scenario.busy]);

  const selectedName = projects.find((project) => project.value === selectedProject)?.label ?? 'CC-AGENT';
  const projectFindings = selectedProject === projectId ? work : [];
  const open = projectFindings.filter((finding) => finding.status === 'open');
  const projectReviews = selectedProject === projectId ? reviews : [];
  const runList = selectedProject === projectId ? [...(currentRun ? [currentRun] : []), ...projectReviews, ...runHistory] : [];
  const configValue = { ...config, projectId: selectedProject, projectName: selectedName, backlogDrainState: drainState, hostOnline: !scenario.offline };

  function setFindingStatusById(ids: string[], status: ProjectOptimizationFindingItem['status']) {
    setWork((old) => old.map((item) => ids.includes(item.id) ? { ...item, status } : item));
  }

  function startRun(title: string, scan = false) {
    setCurrentRun({ ...live, summary: title || live.summary, runKind: scan ? 'broad_discovery' : 'sandbox_repair' });
  }

  function updateRules(ids: string[], status: LearningItem['status']) {
    setRules((old) => old.map((rule) => ids.includes(rule.id) ? { ...rule, status } : rule));
  }

  const props: Props = {
    selfOptStatus: {
      ...statusSeed,
      provisioned: initialized,
      project: { ...statusSeed.project!, id: selectedProject, name: selectedName, hostOnline: !scenario.offline },
      task: initialized ? statusSeed.task : null,
      projectConfig: configValue,
      featureTree: selectedProject === projectId ? tree : null,
      optimizationRuns: runList,
      optimizationFindings: projectFindings,
      findingsSummary: scenario.highEntropy || scenario.denseRun
        ? {
            total: 238,
            open: 44,
            resolved: 44,
            inProgress: 150,
            activeInProgress: 0,
            pendingReview: 150,
            dismissed: 0,
            openBySurface: { ui_ux: 18, cloud: 12, host: 6, tests: 3, boundary: 5 },
            openBySeverity: { high: 16, medium: 20, low: 8 },
            openPoisonedCount: 1,
          }
        : {
            total: projectFindings.length,
            open: open.length,
            resolved: projectFindings.filter((finding) => finding.status === 'resolved').length,
            inProgress: projectFindings.filter((finding) => finding.status === 'in_progress').length,
            activeInProgress: currentRun ? projectFindings.filter((finding) => finding.status === 'in_progress').length : 0,
            pendingReview: currentRun ? 0 : projectFindings.filter((finding) => finding.status === 'in_progress').length,
            dismissed: projectFindings.filter((finding) => finding.status === 'dismissed').length,
            openBySurface: {
              ui_ux: open.filter((finding) => finding.surface === 'ui_ux').length,
              host: open.filter((finding) => finding.surface === 'host').length,
              cloud: 0, tests: 0, boundary: 0,
            },
            openBySeverity: {
              high: open.filter((finding) => finding.severity === 'high').length,
              medium: open.filter((finding) => finding.severity === 'medium').length,
              low: open.filter((finding) => finding.severity === 'low').length,
            },
            openPoisonedCount: open.filter((finding) => finding.attemptCount >= 3).length,
          },
    },
    residentStatus: null,
    foundationStatus: null,
    learnings: rules,
    selectedOptProjectId: selectedProject,
    managedProjectOptions: projects,
    projectName: selectedName,
    hostName: 'MacBook-Pro',
    hostOffline: Boolean(scenario.offline),
    showHostInMeta: true,
    isResidentProject: selectedProject === projectId,
    optTaskMeta: initialized ? statusSeed.task : null,
    boundOptHarness: engine.endsWith('claude') ? 'claude' : 'codex',
    boundOptModel: model,
    boundOptEffort: effort,
    hasActiveOptRun: Boolean(currentRun) && selectedProject === projectId,
    pollDegraded: degraded,
    pendingReviewRuns: projectReviews,
    pendingApprovalRuns: currentRun?.pendingToolApproval ? [currentRun] : [],
    optimizationRuns: runList,
    optimizationFindings: projectFindings,
    subView: view,
    onChangeSubView: setView,
    findingStatusFilter: findingStatus,
    findingSurfaceFilter: surface,
    showAllFindings: allFindings,
    optRunFilter: runFilter,
    showAllOptRuns: allRuns,
    selfOptFilter: ruleFilter,
    expandedDiffRunId: diff,
    loadingDiffRunId: diffState === 'loading' ? diff : null,
    activeDiffSliceByRunId: slices,
    rejectNoteByRunId: notes,
    showRejectNoteRunId: reject,
    showHistoryRejectNoteRunId: historyReject,
    quickFeedback: feedback,
    roleDraftDirty: dirty,
    busyScopes: busy,
    optExecSelectValue: engine,
    optExecOptions: engines,
    optModelValue: model,
    optModelOptions: models,
    optEffortValue: effort,
    optEffortOptions: efforts,
    singleFixedEffort: false,
    effectiveCatalogs: [],
    channelById: new Map(),
    effectiveOptHostId: 'host_mac',
    formatRunStatus: (status) => formatOptRunStatus(status).label,
    renderDiffBox: (id) => (
      <div className="cc-so-well selfopt-fixture-diff" data-testid={`opt-run-diff-${id}`}>
        {diffState === 'loading' ? <StatePanel variant="loading" title="正在加载变更" /> :
          diffState === 'failed' ? <StatePanel variant="error" title="无法读取变更快照" actionLabel="重试加载 Diff" onAction={() => setDiffState('ready')} /> :
          <>
            <div className="cc-so-flex-wrap" role="group" aria-label="按子功能筛选 Diff">
              {['all', 'S-1', 'S-2'].map((slice) => (
                <Button key={slice} size="sm" aria-pressed={(slices[id] ?? 'all') === slice} onClick={() => setSlices({ ...slices, [id]: slice })}>
                  {slice === 'all' ? '全部文件' : slice}
                </Button>
              ))}
            </div>
            {diffFiles.filter((file) => !slices[id] || slices[id] === 'all' || slices[id] === file.slice).map((file) => (
              <details key={file.name} open>
                <summary>{file.name}</summary>
                <pre>{`- ${file.removed}\n+ ${file.added}`}</pre>
              </details>
            ))}
          </>}
      </div>
    ),
    renderRotationChain: () => (
      <details className="selfopt-fixture-rotation">
        <summary>轮转备选链</summary>
        <div className="cc-so-flex-wrap">
          <Button size="sm" aria-pressed={config.autoPoolFallbackEnabled} onClick={() => setConfig({ ...config, autoPoolFallbackEnabled: !config.autoPoolFallbackEnabled })}>
            {config.autoPoolFallbackEnabled ? '关闭自动轮转' : '启用自动轮转'}
          </Button>
          <Button size="sm" onClick={() => setConfig({ ...config, fallbackExecutors: config.fallbackExecutors.length ? [] : [{ ...config.primaryExecutor!, effort: 'medium' }] })}>
            {config.fallbackExecutors.length ? '移除备选' : '添加备选'}
          </Button>
          {config.fallbackExecutors.length > 0 && <span>Codex · gpt-5.4 · 中</span>}
        </div>
      </details>
    ),
    renderArchiveButton: (item) => <Button size="sm" onClick={() => {
      if (archive !== item.id) { setArchive(item.id); return; }
      updateRules([item.id], 'archived');
      setArchive(null);
    }}>{archive === item.id ? '确认归档' : '归档'}</Button>,
    renderRevisionsSection: (item) => (
      <>
        <Button size="sm" aria-expanded={revision === item.id} onClick={() => setRevision(revision === item.id ? null : item.id)}>版本历史</Button>
        {revision === item.id && <div className="cc-so-flex-wrap">
          <span>v2 · 补充触控热区</span>
          <Button size="sm" onClick={() => { setRevision(null); setActivity('已回滚至 v1'); }}>回滚 v1</Button>
        </div>}
      </>
    ),
    onSelectProject: setSelectedProject,
    onRetryPoll: () => setDegraded(false),
    onOpenResidentSession: () => {
      if (!initialized) {
        setInitialized(true);
        setConfig({ ...config, enabled: true });
      } else setActivity('已打开常驻会话');
    },
    onRunPrimarySmartScan: () => startRun('功能树智能巡检'),
    onTriggerGlobalScan: () => startRun('六维轮巡'),
    onTriggerBroadDiscovery: async () => startRun('全仓扫描', true),
    onRunFeatureTree: async (options) => startRun(options?.node?.title ?? options?.domain?.domainTitle ?? '功能树智能巡检'),
    onSyncFeatureTree: async () => { setTree(statusSeed.featureTree); setActivity('功能树已同步'); },
    onRepairFindings: async (ids) => { setFindingStatusById(ids, 'in_progress'); startRun('修复问题池条目'); },
    onUpdateFindingStatus: async (item, status) => setFindingStatusById([item.id], status),
    onBatchUpdateFindingsStatus: async (ids, status) => { setFindingStatusById(ids, status); return true; },
    onDedupeFindings: async () => {
      const titles = new Set<string>();
      setWork(work.filter(({ title }) => { if (titles.has(title)) return false; titles.add(title); return true; }));
      setActivity('重复问题检查完成');
    },
    onDelegateAllFindings: async (opts) => setDrainState({ ...drain, ...opts, initialEligibleCount: open.length }),
    onPauseDelegateAllFindings: async () => setDrainState((previous) => previous && { ...previous, active: false, pausedReason: 'manual_pause' }),
    onTriggerDimensionScan: async (_slug, title) => startRun(title),
    onSandboxToolApproval: (_id, decision) => setCurrentRun(decision === 'allow_once' ? live : null),
    onDisposeRun: (run, action, note) => {
      setBusy((previous) => ({ ...previous, disposeRun: run.id }));
      setReviews((old) => old.filter(({ id }) => id !== run.id));
      setRunHistory((old) => [{ ...run, status: action === 'merge' ? 'merged_manual' : 'discarded', summary: note || run.summary }, ...old]);
      setReject(null);
      setHistoryReject(null);
    },
    onBatchDiscardPendingReviews: async () => {
      setRunHistory((old) => [...reviews.map((run) => ({ ...run, status: 'discarded' })), ...old]);
      setReviews([]);
    },
    onToggleDiff: (id) => { setDiff(diff === id ? null : id); setDiffState('ready'); },
    onFocusDiffSlice: (id, slice) => { setDiff(id); setDiffState('ready'); setSlices({ ...slices, [id]: slice }); },
    onSetShowRejectNoteRunId: setReject,
    onSetShowHistoryRejectNoteRunId: setHistoryReject,
    onChangeRejectNote: (id, value) => setNotes({ ...notes, [id]: value }),
    onChangeFindingStatusFilter: setFindingStatus,
    onChangeFindingSurfaceFilter: setSurface,
    onToggleShowAllFindings: () => setAllFindings(!allFindings),
    onChangeOptRunFilter: setRunFilter,
    onToggleShowAllOptRuns: () => setAllRuns(!allRuns),
    onChangeSelfOptFilter: setRuleFilter,
    onUpdateDisposalPolicy: (value) => setConfig({ ...config, disposalPolicy: value }),
    onUpdateUiDisposalPolicy: (value) => setConfig({ ...config, uiDisposalPolicy: value }),
    onToggleProjectEnabled: () => setConfig({ ...config, enabled: !config.enabled }),
    onSynthesizeBench: () => setActivity('基线检查完成'),
    onSelectExecutorRaw: setEngine,
    onSelectModel: setModel,
    onSelectEffort: setEffort,
    onSyncLiveModels: () => {
      setBusy((previous) => ({ ...previous, syncModels: true }));
      window.setTimeout(() => setBusy((previous) => ({ ...previous, syncModels: false })), 300);
    },
    onSaveRoleExecutors: async (value) => { setConfig({ ...config, roleExecutors: value }); setDirty(false); },
    onRoleDraftDirtyChange: setDirty,
    onChangeQuickFeedback: setFeedback,
    onSubmitQuickFeedback: () => { if (feedback.trim()) { setFeedback(''); setActivity('问题已提交'); } },
    onApplyLearning: (item) => updateRules([item.id], 'applied'),
    onBatchLearningAction: async (ids, action) => { updateRules(ids, action === 'apply' ? 'applied' : 'archived'); return true; },
    onOpenFoundationTab: () => setActivity('已打开个人记忆底座'),
    onOpenTask: (id) => setActivity('已打开沙箱会话 ' + id),
  };

  return (
    <div ref={stageRef} className="selfopt-fixture-stage v3-secondary-modal-body" data-selfopt-scenario={scenario.id}>
      {children(props)}
      {activity && <div className="cc-so-well" role="status">{activity}</div>}
    </div>
  );
}
