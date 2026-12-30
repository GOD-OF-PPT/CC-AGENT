import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { hasActiveConfirmArm } from '../../../components/ui/ConfirmArm';
import { ChevronDownIcon } from '../../../components/ui/icons';
import { Badge, Banner, Button, StudioSelect } from '../../../components/ui/primitives';
import {
  CHILD_DISMISSIBLE_POPOVER_SELECTOR,
  isTopmostModalContainer,
} from '../../../lib/useModalFocus';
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
import '../self-optimize-workspace.css';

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
  onDedupeFindings?: () => Promise<void>;
  onDelegateAllFindings: (opts: { mode: BacklogDrainMode; maxConcurrency: number }) => Promise<void>;
  onPauseDelegateAllFindings: () => Promise<void>;
  onTriggerDimensionScan: (slug: string, title: string, index: number, total: number) => Promise<void>;
  onSandboxToolApproval: (approvalId: string, decision: 'allow_once' | 'deny', runId: string) => void;
  onDisposeRun: (run: ProjectOptimizationRunItem, action: 'merge' | 'discard', note?: string) => void;
  onBatchDiscardPendingReviews?: () => Promise<void>;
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

const SUB_VIEW_ORDER = ['overview', 'explore', 'config', 'learnings'] as const;

function isElementVisible(el: HTMLElement): boolean {
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
  if (el.closest('[hidden], [aria-hidden="true"]')) return false;
  const style = window.getComputedStyle(el);
  return style.display !== 'none' && style.visibility !== 'hidden';
}

const MODAL_BACKDROP_SELECTOR =
  '.v3-modal-backdrop, .v3-secondary-modal-backdrop, .cc-feedback-backdrop';

function parseComputedZIndex(node: HTMLElement | null): number | null {
  if (!node) return null;
  const parsed = Number.parseInt(window.getComputedStyle(node).zIndex, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function getComputedZIndex(node: HTMLElement): number {
  const backdrop = node.closest<HTMLElement>(MODAL_BACKDROP_SELECTOR);
  const backdropZ = parseComputedZIndex(backdrop);
  if (backdropZ !== null) return backdropZ;
  const selfZ = parseComputedZIndex(node);
  if (selfZ !== null) return selfZ;
  let cur: HTMLElement | null = node.parentElement;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    if (style.position !== 'static') {
      const parsed = Number.parseInt(style.zIndex, 10);
      if (Number.isFinite(parsed)) return parsed;
    }
    cur = cur.parentElement;
  }
  return 0;
}

function isContainerTopmostInteractive(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return false;
  if (!isTopmostModalContainer(el)) return false;
  const ownDialog = el.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
  const ownZ = ownDialog ? getComputedZIndex(ownDialog) : 0;
  const dialogs = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"], .cc-feedback-backdrop',
  );
  for (const dialog of dialogs) {
    if (dialog === ownDialog || dialog === el || dialog.contains(el)) continue;
    if (!isElementVisible(dialog)) continue;
    if (!ownDialog) return false;
    const dialogZ = getComputedZIndex(dialog);
    if (dialogZ > ownZ) return false;
    if (
      dialogZ === ownZ &&
      Boolean(ownDialog.compareDocumentPosition(dialog) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      return false;
    }
  }
  return true;
}

function hasVisibleChildPopover(excludeEl?: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false;
  const popovers = document.querySelectorAll<HTMLElement>(CHILD_DISMISSIBLE_POPOVER_SELECTOR);
  for (const pop of popovers) {
    if (excludeEl && (pop === excludeEl || excludeEl.contains(pop))) continue;
    if (isElementVisible(pop)) return true;
  }
  return false;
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
  const [contextOpen, setContextOpen] = useState(false);
  const [contextToggleFocused, setContextToggleFocused] = useState(false);
  const [splitMenuStyle, setSplitMenuStyle] = useState<CSSProperties | undefined>(undefined);
  const [bypassOnboarding, setBypassOnboarding] = useState(false);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [pendingProjectSwitchId, setPendingProjectSwitchId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const splitRef = useRef<HTMLDivElement | null>(null);
  const splitMenuRef = useRef<HTMLDivElement | null>(null);
  const splitMenuShiftRef = useRef(0);
  const pendingMenuFocusRef = useRef<'first' | 'last' | null>(null);
  const subTabRefs = useRef<Partial<Record<SelfOptSubView, HTMLButtonElement | null>>>({});
  const highlightTimerRef = useRef<number | null>(null);
  const focusPipelineTimerRef = useRef<number | null>(null);
  const tabIdPrefix = useId();
  const splitMenuId = `${tabIdPrefix}-split-menu`;
  const contextId = `${tabIdPrefix}-context`;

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

  function focusSplitCaret() {
    window.requestAnimationFrame(() => {
      splitRef.current?.querySelector<HTMLButtonElement>('.cc-so-split-caret')?.focus();
    });
  }

  function getEnabledSplitMenuItems(): HTMLButtonElement[] {
    if (!splitMenuRef.current) return [];
    return Array.from(
      splitMenuRef.current.querySelectorAll<HTMLButtonElement>(
        'button.cc-so-split-item:not(:disabled)',
      ),
    );
  }

  function focusSplitMenuEdge(edge: 'first' | 'last') {
    const items = getEnabledSplitMenuItems();
    if (items.length === 0) {
      splitMenuRef.current?.focus();
      return;
    }
    (edge === 'last' ? items[items.length - 1] : items[0])?.focus();
  }

  // Close Split CTA dropdown on Escape (topmost & no active confirm/popover) or outside pointerdown
  useEffect(() => {
    if (!splitMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape') return;
      if (hasActiveConfirmArm()) return;
      if (hasVisibleChildPopover(splitMenuRef.current)) return;
      if (!isContainerTopmostInteractive(rootRef.current)) return;
      e.preventDefault();
      e.stopPropagation();
      setSplitMenuOpen(false);
      focusSplitCaret();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!splitRef.current?.contains(e.target as Node)) {
        setSplitMenuOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [splitMenuOpen]);

  // Apply deferred keyboard focus when opening Split CTA via ArrowDown/ArrowUp
  useEffect(() => {
    if (!splitMenuOpen || !pendingMenuFocusRef.current) return;
    const edge = pendingMenuFocusRef.current;
    pendingMenuFocusRef.current = null;
    focusSplitMenuEdge(edge);
  }, [splitMenuOpen]);

  // Clamp Split CTA menu horizontally within 12px viewport margins on >640px screens
  useLayoutEffect(() => {
    if (!splitMenuOpen) {
      splitMenuShiftRef.current = 0;
      setSplitMenuStyle(undefined);
      return;
    }
    const updatePosition = () => {
      const menuEl = splitMenuRef.current;
      if (!menuEl || window.innerWidth <= 640) {
        splitMenuShiftRef.current = 0;
        setSplitMenuStyle(undefined);
        return;
      }
      const rect = menuEl.getBoundingClientRect();
      if (rect.width <= 0) {
        splitMenuShiftRef.current = 0;
        setSplitMenuStyle(undefined);
        return;
      }
      const margin = 12;
      const naturalLeft = rect.left - splitMenuShiftRef.current;
      const maxLeft = Math.max(margin, window.innerWidth - margin - rect.width);
      const clampedLeft = Math.min(Math.max(naturalLeft, margin), maxLeft);
      const nextShift = Math.round(clampedLeft - naturalLeft);
      if (nextShift === 0) {
        if (splitMenuShiftRef.current !== 0) {
          splitMenuShiftRef.current = 0;
          setSplitMenuStyle(undefined);
        }
        return;
      }
      if (nextShift !== splitMenuShiftRef.current) {
        splitMenuShiftRef.current = nextShift;
        setSplitMenuStyle({ transform: `translateX(${nextShift}px)` });
      }
    };
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [splitMenuOpen]);

  // Clear pending dirty-draft project switch banner when draft is no longer dirty or project changes externally
  useEffect(() => {
    if (!roleDraftDirty) {
      setPendingProjectSwitchId(null);
    }
  }, [roleDraftDirty]);

  useEffect(() => {
    setPendingProjectSwitchId(null);
  }, [selectedOptProjectId]);

  // Clear highlight & scroll timers on unmount
  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      if (focusPipelineTimerRef.current !== null) {
        window.clearTimeout(focusPipelineTimerRef.current);
        focusPipelineTimerRef.current = null;
      }
    };
  }, []);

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

  function handleSubTabKeyDown(
    e: ReactKeyboardEvent<HTMLButtonElement>,
    current: SelfOptSubView,
  ) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const idx = SUB_VIEW_ORDER.indexOf(current);
    let next: SelfOptSubView | null = null;
    if (e.key === 'ArrowRight') {
      next = SUB_VIEW_ORDER[(idx + 1) % SUB_VIEW_ORDER.length]!;
    } else if (e.key === 'ArrowLeft') {
      next = SUB_VIEW_ORDER[(idx - 1 + SUB_VIEW_ORDER.length) % SUB_VIEW_ORDER.length]!;
    } else if (e.key === 'Home') {
      next = SUB_VIEW_ORDER[0]!;
    } else if (e.key === 'End') {
      next = SUB_VIEW_ORDER[SUB_VIEW_ORDER.length - 1]!;
    }
    if (!next) return;
    e.preventDefault();
    handleSwitchSubView(next);
    subTabRefs.current[next]?.focus();
  }

  function handleSplitCaretKeyDown(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const edge = e.key === 'ArrowUp' ? 'last' : 'first';
    if (splitMenuOpen) {
      focusSplitMenuEdge(edge);
    } else {
      pendingMenuFocusRef.current = edge;
      setSplitMenuOpen(true);
    }
  }

  function handleSplitMenuKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Tab') {
      setSplitMenuOpen(false);
      return;
    }
    if (
      e.key !== 'ArrowDown' &&
      e.key !== 'ArrowUp' &&
      e.key !== 'Home' &&
      e.key !== 'End'
    ) {
      return;
    }
    e.preventDefault();
    const items = getEnabledSplitMenuItems();
    if (items.length === 0) {
      splitMenuRef.current?.focus();
      return;
    }
    if (e.key === 'Home') {
      items[0]?.focus();
      return;
    }
    if (e.key === 'End') {
      items[items.length - 1]?.focus();
      return;
    }
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') {
      const nextIdx = currentIdx < 0 ? 0 : (currentIdx + 1) % items.length;
      items[nextIdx]?.focus();
    } else {
      const prevIdx =
        currentIdx < 0 ? items.length - 1 : (currentIdx - 1 + items.length) % items.length;
      items[prevIdx]?.focus();
    }
  }

  function handleJumpToProposal(runId: string) {
    setHighlightedRunId(runId);
    const el = document.getElementById(`so-proposal-${runId}`);
    if (el) {
      el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    } else {
      scrollSecondaryModalBodyToTop(rootRef.current);
    }
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedRunId((prev) => (prev === runId ? null : prev));
    }, 2400);
  }

  function handleFocusLivePipeline() {
    if (subView !== 'overview') {
      onChangeSubView('overview');
    }
    if (focusPipelineTimerRef.current !== null) {
      window.clearTimeout(focusPipelineTimerRef.current);
    }
    focusPipelineTimerRef.current = window.setTimeout(() => {
      focusPipelineTimerRef.current = null;
      const el = document.getElementById('so-six-role-anchor');
      el?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }, 40);
  }

  const cronExpr =
    selfOptStatus?.projectConfig?.cronExpr || projectAutomation?.cronExpr || '0 */6 * * *';
  const cronHint = formatCronHumanHint(cronExpr);
  const isRunning = hasActiveOptRun || optTaskMeta?.status === 'running';
  const contextStatus = hostOffline ? '离线只读'
    : !isProvisioned ? '待初始化'
    : isRunning ? '巡检运行中'
    : optTaskMeta?.status === 'failed' ? '会话待恢复' : '在线待命';
  const canRetryPoll = pollDegraded && hasActiveOptRun;

  if (isColdStart) {
    return (
      <div ref={rootRef} className="cc-so-root cc-so-workspace">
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
    <div
      ref={rootRef}
      className="cc-so-root cc-so-workspace"
      data-view={subView}
      data-context-open={contextOpen}
      data-has-review={pendingReviewRuns.length > 0}
    >
      {/* Compact Context Bar */}
      <div className="cc-so-context-bar" data-testid="self-opt-context-bar">
        <div className="cc-so-context-top">
          <div className="cc-so-context-identity">
            <div className="cc-so-context-heading">
              <h2>{projectName} 自优化</h2>
              <span className="cc-so-context-signal" role="status" data-tone={hostOffline ? 'alert' : isRunning ? 'live' : undefined}>
                {contextStatus}
              </span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="cc-so-context-toggle"
                aria-label="运行信息"
                aria-controls={contextId}
                aria-expanded={contextOpen}
                data-escape-trap={contextOpen && contextToggleFocused ? 'true' : undefined}
                onFocus={() => setContextToggleFocused(true)}
                onBlur={() => setContextToggleFocused(false)}
                onClick={() => setContextOpen((open) => !open)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229 || event.key !== 'Escape' || !contextOpen) return;
                  event.preventDefault();
                  event.stopPropagation();
                  setContextOpen(false);
                }}
              >
                <ChevronDownIcon size={14} />
              </Button>
            </div>
            <div id={contextId} className="cc-so-context-details" hidden={!contextOpen}>
              {optTaskMeta?.title && <div className="cc-so-context-meta">常驻会话：{optTaskMeta.title}</div>}
              <div className="cc-so-context-meta">
                {isResidentProject ? 'System 2 · 构建于「自进化记忆底座」之上' : '通用项目隔离沙箱'}
                {projectAutomation && (
                  <span>
                    {' · '}全局 {selfOptStatus?.auditDimensions?.length ?? 6} 维巡检 {cronExpr}
                    {cronHint && cronHint !== cronExpr ? ` · ${cronHint}` : ''}
                  </span>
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
                  if (splitMenuOpen) setSplitMenuOpen(false);
                  if (hasActiveOptRun) {
                    handleFocusLivePipeline();
                  } else {
                    props.onRunPrimarySmartScan();
                  }
                }}
              >
                {hasActiveOptRun ? '查看进度' : '启动巡检'}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="primary"
                className="cc-so-split-caret"
                aria-label="展开更多巡检模式"
                aria-expanded={splitMenuOpen}
                aria-haspopup="menu"
                aria-controls={splitMenuOpen ? splitMenuId : undefined}
                onKeyDown={handleSplitCaretKeyDown}
                onClick={() => setSplitMenuOpen((v) => !v)}
              >
                <ChevronDownIcon size={12} />
              </Button>

              {splitMenuOpen && (
                <div
                  ref={splitMenuRef}
                  id={splitMenuId}
                  tabIndex={-1}
                  style={splitMenuStyle}
                  className="cc-so-split-menu"
                  role="menu"
                  data-escape-trap="true"
                  data-testid="self-opt-split-menu"
                  onKeyDown={handleSplitMenuKeyDown}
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

      {(hostOffline || canRetryPoll) && (
        <div data-testid={hostOffline ? 'self-opt-offline-banner' : 'self-opt-poll-banner'}>
          <Banner
            tone="amber"
            action={canRetryPoll && (
              <Button type="button" size="sm" onClick={props.onRetryPoll}>重试同步</Button>
            )}
          >
            {hostOffline
              ? `宿主机 ${hostName || '目标主机'} 离线，只读查看快照、历史和规范。主机重连后恢复执行。`
              : '实时进度同步失败，当前流水线状态可能滞后。'}
          </Banner>
        </div>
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
        onBatchDiscardPendingReviews={props.onBatchDiscardPendingReviews}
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
                  ? `单沙箱清池 · 内并行 ${drainState.maxConcurrency} 路`
                  : '单沙箱清池 · 串行'}
              </Badge>
            )}
            {activeRun.megaBatch?.enabled && (
              <Badge tone="purple">
                合并 {activeRun.megaBatch.findingCount} 项
                {activeRun.megaBatch.batchIndex && activeRun.megaBatch.totalPlannedBatches
                  ? ` · 第 ${activeRun.megaBatch.batchIndex}/${activeRun.megaBatch.totalPlannedBatches} 轮`
                  : ''}
              </Badge>
            )}
            <strong style={{ fontSize: 'var(--fs-meta)', color: 'var(--ink)' }}>
              {activeRuns.length > 1
                ? activeRuns.map((r) => r.featureNodeTitle || r.auditDimension).join(' / ')
                : activeRun.featureNodeTitle || activeRun.auditDimension}
            </strong>
            <code className="mono" style={{ fontSize: 'var(--fs-meta)', color: 'var(--dim)' }}>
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
            ref={(el) => {
              subTabRefs.current.overview = el;
            }}
            id={`${tabIdPrefix}-tab-overview`}
            type="button"
            role="tab"
            aria-controls={`${tabIdPrefix}-panel-overview`}
            aria-selected={subView === 'overview'}
            tabIndex={subView === 'overview' ? 0 : -1}
            className={`cc-so-subtab-btn${subView === 'overview' ? ' active' : ''}`}
            onKeyDown={(e) => handleSubTabKeyDown(e, 'overview')}
            onClick={() => handleSwitchSubView('overview')}
          >
            <span>运行与流水线</span>
            {hasActiveOptRun && <Badge tone="purple">运行中</Badge>}
          </button>
          <button
            ref={(el) => {
              subTabRefs.current.explore = el;
            }}
            id={`${tabIdPrefix}-tab-explore`}
            type="button"
            role="tab"
            aria-controls={`${tabIdPrefix}-panel-explore`}
            aria-selected={subView === 'explore'}
            tabIndex={subView === 'explore' ? 0 : -1}
            className={`cc-so-subtab-btn${subView === 'explore' ? ' active' : ''}`}
            onKeyDown={(e) => handleSubTabKeyDown(e, 'explore')}
            onClick={() => handleSwitchSubView('explore')}
          >
            <span>功能树与问题池</span>
            {drainActive && <Badge tone="blue">清池中</Badge>}
            {openFindingsCount > 0 && <Badge tone="purple">待修 {openFindingsCount}</Badge>}
          </button>
          <button
            ref={(el) => {
              subTabRefs.current.config = el;
            }}
            id={`${tabIdPrefix}-tab-config`}
            type="button"
            role="tab"
            aria-controls={`${tabIdPrefix}-panel-config`}
            aria-selected={subView === 'config'}
            tabIndex={subView === 'config' ? 0 : -1}
            className={`cc-so-subtab-btn${subView === 'config' ? ' active' : ''}`}
            onKeyDown={(e) => handleSubTabKeyDown(e, 'config')}
            onClick={() => handleSwitchSubView('config')}
          >
            <span>策略与模型</span>
            {roleDraftDirty && <Badge tone="amber">未保存</Badge>}
          </button>
          <button
            ref={(el) => {
              subTabRefs.current.learnings = el;
            }}
            id={`${tabIdPrefix}-tab-learnings`}
            type="button"
            role="tab"
            aria-controls={`${tabIdPrefix}-panel-learnings`}
            aria-selected={subView === 'learnings'}
            tabIndex={subView === 'learnings' ? 0 : -1}
            className={`cc-so-subtab-btn${subView === 'learnings' ? ' active' : ''}`}
            onKeyDown={(e) => handleSubTabKeyDown(e, 'learnings')}
            onClick={() => handleSwitchSubView('learnings')}
          >
            <span>规范与技能 ({projectLearnings.length})</span>
            {proposedLearningsCount > 0 && <Badge tone="amber">待审 {proposedLearningsCount}</Badge>}
          </button>
        </div>
      </div>

      <div
        role="tabpanel"
        id={`${tabIdPrefix}-panel-${subView}`}
        aria-labelledby={`${tabIdPrefix}-tab-${subView}`}
        className="cc-so-tabpanel"
      >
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
          latestRun={activeRun ?? optimizationRuns[0] ?? null}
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
          onDedupeFindings={props.onDedupeFindings}
          onDelegateAllFindings={props.onDelegateAllFindings}
          onPauseDelegateAllFindings={props.onPauseDelegateAllFindings}
          onOpenReviewInbox={() => handleSwitchSubView('overview')}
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
    </div>
  );
}
