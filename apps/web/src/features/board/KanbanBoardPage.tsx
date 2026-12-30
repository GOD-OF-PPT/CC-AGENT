import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { hasActiveConfirmArm } from '../../components/ui/ConfirmArm';
import { CloseIcon, FilterFunnelIcon, PlusIcon, SearchIcon } from '../../components/ui/icons';
import { Badge, Button, HarnessBadge, StudioSelect } from '../../components/ui/primitives';
import { useIsMobileTouch } from '../../lib/mobileTouch';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import type { HostItem, ProjectItem, StandardRole, TaskItem } from '../../lib/api';
import { acceptanceDisposalCopy, isQuestionApproval, type ApprovalItem } from '../approvals/ApprovalSheet';
import { formatShortTime, type UnifiedSessionItem } from '../workbench/sessionGrouping';

const STANDALONE_HIGHER_OVERLAY_SELECTOR =
  '[aria-modal="true"], .v3-modal-backdrop, .v3-shortcuts-backdrop, .v3-jump-backdrop, .v3-approval-sheet-backdrop, .v3-confirm-modal-backdrop, .v3-takeover-backdrop, .v3-switch-preflight-backdrop, .v3-text-modal-backdrop, .cc-lightbox-backdrop, .cc-feedback-backdrop, .cc-feedback-lightbox, .cc-ap-backdrop, .v4-quota-info-sheet-backdrop, .v5-mobile-control-sheet, .v3-stash-popover.is-mobile-sheet, .v3-mobile-sheet-backdrop, .v3-model-sheet-backdrop';

function hasOpenKanbanChildPopover(): boolean {
  if (typeof document === 'undefined') return false;
  return Array.from(
    document.querySelectorAll<HTMLElement>('.cc-studio-select-menu, .cc-disabled-touch-tip'),
  ).some((node) => {
    const st = window.getComputedStyle(node);
    return st.display !== 'none' && st.visibility !== 'hidden';
  });
}

function isKanbanLayerTopmost(el: HTMLElement | null): boolean {
  if (!el || typeof document === 'undefined') return false;
  const ownLayer = el.closest('.v3-modal-backdrop, [aria-modal="true"]');
  if (ownLayer) {
    if (!isTopmostModalContainer(el)) return false;
    const foreignModals = Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]')).filter(
      (node) => {
        if (node === ownLayer || node.contains(el) || el.contains(node)) return false;
        const st = window.getComputedStyle(node);
        return st.display !== 'none' && st.visibility !== 'hidden';
      },
    );
    if (foreignModals.length > 0) {
      const ownZ = Number.parseInt(window.getComputedStyle(ownLayer).zIndex, 10) || 0;
      const hasHigher = foreignModals.some((m) => {
        const z = Number.parseInt(window.getComputedStyle(m).zIndex, 10) || 0;
        if (z > ownZ) return true;
        if (z === ownZ) {
          return Boolean(ownLayer.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING);
        }
        return false;
      });
      if (hasHigher) return false;
    }
    return true;
  }
  const openOverlays = Array.from(
    document.querySelectorAll<HTMLElement>(STANDALONE_HIGHER_OVERLAY_SELECTOR),
  ).filter((node) => {
    if (node.contains(el) || el.contains(node)) return false;
    const st = window.getComputedStyle(node);
    return st.display !== 'none' && st.visibility !== 'hidden';
  });
  return openOverlays.length === 0;
}

interface KanbanBoardPageProps {
  hosts: HostItem[];
  projects: ProjectItem[];
  tasks: TaskItem[];
  pendingApprovals?: ApprovalItem[];
  onOpenApproval?: (approvalId: string) => void;
  unifiedSessions?: UnifiedSessionItem[];
  onOpenTask: (taskId: string) => void;
  onOpenExternal?: (extId: string) => void;
  onOpenNewTask: () => void;
}

const ACTIVE_ACCEPTANCE_STATUSES = new Set([
  'armed',
  'in_review',
  'changes_requested',
  'escalated',
  'approved',
]);

export interface ResolvedTaskAcceptance {
  status: string;
  currentRound: number;
  maxRounds: number;
  reviewerTaskId: string | null;
  reviewerTitle: string | null;
  reviewerHarness: string | null;
  reviewerModel: string | null;
  verdict: string | null;
  verdictSummary: string | null;
  escalationReason: string | null;
  pendingApprovalId: string | null;
  lastSummary: string | null;
}

export function resolveTaskAcceptance(task: TaskItem): ResolvedTaskAcceptance | null {
  const raw = task as unknown as Record<string, unknown>;
  const base = (task.acceptance ??
    (raw.handoffContract as ResolvedTaskAcceptanceInput | null | undefined) ??
    (raw.handoffSummary as ResolvedTaskAcceptanceInput | null | undefined) ??
    (raw.acceptanceSummary as ResolvedTaskAcceptanceInput | null | undefined) ??
    null) as ResolvedTaskAcceptanceInput | null;
  const status =
    task.handoffStatus ??
    (typeof raw.acceptanceStatus === 'string' ? raw.acceptanceStatus : null) ??
    base?.status ??
    null;
  if (!status && !base) return null;
  const effectiveStatus = status ?? base?.status ?? 'armed';
  const verdictSummary = task.verdictSummary ?? base?.verdictSummary ?? null;
  const lastSummary = base?.lastSummary ?? null;
  const escalationReason =
    task.escalationReason ??
    base?.escalationReason ??
    (effectiveStatus === 'escalated' ? verdictSummary || lastSummary : null);
  return {
    status: effectiveStatus,
    currentRound: task.currentRound ?? base?.currentRound ?? 0,
    maxRounds: task.maxRounds ?? base?.maxRounds ?? 5,
    reviewerTaskId: task.reviewerTaskId ?? base?.reviewerTaskId ?? null,
    reviewerTitle:
      base?.reviewerTitle ?? (typeof raw.reviewerTitle === 'string' ? raw.reviewerTitle : null),
    reviewerHarness:
      base?.reviewerHarness ??
      (typeof raw.reviewerHarness === 'string' ? raw.reviewerHarness : null),
    reviewerModel:
      base?.reviewerModel ?? (typeof raw.reviewerModel === 'string' ? raw.reviewerModel : null),
    verdict: task.verdict ?? null,
    verdictSummary,
    escalationReason,
    pendingApprovalId: base?.pendingApprovalId ?? null,
    lastSummary,
  };
}

interface ResolvedTaskAcceptanceInput {
  status?: string | null;
  currentRound?: number | null;
  maxRounds?: number | null;
  reviewerTaskId?: string | null;
  reviewerTitle?: string | null;
  reviewerHarness?: string | null;
  reviewerModel?: string | null;
  verdictSummary?: string | null;
  escalationReason?: string | null;
  pendingApprovalId?: string | null;
  lastSummary?: string | null;
}

export function hasActiveAcceptance(task: TaskItem): boolean {
  const acceptance = resolveTaskAcceptance(task);
  return Boolean(acceptance && ACTIVE_ACCEPTANCE_STATUSES.has(acceptance.status));
}

export function isAcceptanceReviewTask(task: TaskItem): boolean {
  if (task.status !== 'review' && task.status !== 'running') return false;
  const acceptance = resolveTaskAcceptance(task);
  if (!acceptance) return false;
  if (task.status === 'review') return ACTIVE_ACCEPTANCE_STATUSES.has(acceptance.status);
  return acceptance.status === 'in_review' || acceptance.status === 'escalated';
}

function acceptanceStatusLabel(status: string): string {
  switch (status) {
    case 'armed':
      return '待触发验收';
    case 'in_review':
      return '独立验收中';
    case 'changes_requested':
      return '需返工修复';
    case 'approved':
      return '验收通过';
    case 'disposed':
      return '已处置完成';
    case 'escalated':
      return '已升级人工裁决';
    case 'cancelled':
      return '验收已取消';
    default:
      return '验收进行中';
  }
}

function acceptanceBadgeTone(status: string): 'default' | 'purple' | 'blue' | 'amber' | 'green' | 'red' {
  switch (status) {
    case 'in_review':
      return 'blue';
    case 'changes_requested':
      return 'amber';
    case 'escalated':
      return 'red';
    case 'approved':
    case 'disposed':
      return 'green';
    case 'armed':
      return 'purple';
    default:
      return 'default';
  }
}

function verdictStatusLabel(verdict: string | null): string {
  switch (verdict) {
    case 'approved':
      return '通过';
    case 'changes_requested':
      return '需返工';
    case 'escalate':
      return '升级人工裁决';
    default:
      return verdict || '';
  }
}

interface ColumnDef {
  key: string;
  label: string;
  tone: 'default' | 'purple' | 'blue' | 'amber' | 'green' | 'red';
  match: (task: TaskItem) => boolean;
}

const KANBAN_COLUMNS: ColumnDef[] = [
  { key: 'queued', label: '待办', tone: 'default', match: (t) => t.status === 'queued' },
  { key: 'plan_review', label: '计划待确认', tone: 'purple', match: (t) => t.status === 'plan_review' },
  { key: 'running', label: '进行中', tone: 'blue', match: (t) => t.status === 'running' && !isAcceptanceReviewTask(t) },
  { key: 'waiting_approval', label: '待审批', tone: 'amber', match: (t) => t.status === 'waiting_approval' },
  {
    key: 'review',
    label: '验收待审查',
    tone: 'blue',
    match: (t) => isAcceptanceReviewTask(t),
  },
  {
    key: 'session_ended',
    label: '会话已结束',
    tone: 'default',
    match: (t) => t.status === 'review' && !isAcceptanceReviewTask(t),
  },
  { key: 'completed', label: '完成', tone: 'green', match: (t) => t.status === 'completed' },
  { key: 'failed', label: '失败', tone: 'red', match: (t) => t.status === 'failed' },
  { key: 'cancelled', label: '已取消', tone: 'default', match: (t) => t.status === 'cancelled' },
];

export const ROLE_META: Record<
  StandardRole,
  { short: string; label: string; className: string; bg: string; fg: string }
> = {
  orchestrator: {
    short: '编',
    label: '编排者',
    className: 'cc-role-orchestrator',
    bg: 'var(--role-orchestrator-bg, rgba(168,85,247,0.16))',
    fg: 'var(--role-orchestrator-fg, var(--purple))',
  },
  designer: {
    short: '设',
    label: '设计者',
    className: 'cc-role-designer',
    bg: 'var(--role-designer-bg, rgba(219,39,119,0.14))',
    fg: 'var(--role-designer-fg, #db2777)',
  },
  implementer: {
    short: '实',
    label: '实施者',
    className: 'cc-role-implementer',
    bg: 'var(--role-implementer-bg, var(--bluewash))',
    fg: 'var(--role-implementer-fg, var(--blue))',
  },
  reviewer: {
    short: '审',
    label: '审查者',
    className: 'cc-role-reviewer',
    bg: 'var(--role-reviewer-bg, var(--greenwash))',
    fg: 'var(--role-reviewer-fg, var(--green))',
  },
  supervisor: {
    short: '监',
    label: '监督者',
    className: 'cc-role-supervisor',
    bg: 'var(--role-supervisor-bg, var(--amberwash))',
    fg: 'var(--role-supervisor-fg, var(--amber))',
  },
};

function getRoleMeta(role: TaskItem['role']) {
  return role && Object.hasOwn(ROLE_META, role) ? ROLE_META[role] : undefined;
}

function groupTaskBlockers(tasks: TaskItem[], pendingApprovals: ApprovalItem[] = []) {
  const parentById = new Map<string, string>();
  const childCounts = new Map<string, number>();
  const approvalsByTask = new Map<string, ApprovalItem[]>();
  const blockersByParent = new Map<string, TaskItem[]>();
  for (const task of tasks) {
    if (!task.parentTaskId) continue;
    parentById.set(task.id, task.parentTaskId);
    childCounts.set(task.parentTaskId, (childCounts.get(task.parentTaskId) ?? 0) + 1);
  }
  for (const approval of pendingApprovals) {
    if (approval.status !== 'pending' || !approval.id?.trim()) continue;
    const items = approvalsByTask.get(approval.taskId) ?? [];
    items.push(approval);
    approvalsByTask.set(approval.taskId, items);
  }

  // Walk up from each blocker in board order, including ancestors outside the current filters.
  for (const task of tasks) {
    if (task.lifecycleState === 'settled') continue;
    const needsAttention = task.status === 'waiting_approval' || task.status === 'plan_review';
    if (!needsAttention && !approvalsByTask.has(task.id)) continue;
    const visited = new Set([task.id]);
    let parentId = parentById.get(task.id);
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const blockers = blockersByParent.get(parentId) ?? [];
      blockers.push(task);
      blockersByParent.set(parentId, blockers);
      parentId = parentById.get(parentId);
    }
  }
  return { childCounts, approvalsByTask, blockersByParent };
}

function ApprovalActions({
  approvals,
  onOpenApproval,
}: {
  approvals?: ApprovalItem[];
  onOpenApproval?: (approvalId: string) => void;
}) {
  if (!onOpenApproval || !approvals?.length) return null;
  return approvals.map((approval) => {
    const disposal = acceptanceDisposalCopy(approval);
    const label = isQuestionApproval(approval)
      ? '回答提问'
      : disposal ? '确认验收处置' : approval.category === 'optimization_review' ? '确认自优化合入' : '立即审批';
    const summary = disposal?.scope ?? approval.title;
    return (
      <button
        key={approval.id}
        type="button"
        className="v4-kanban-approval"
        aria-label={`${label} · ${summary} · ${approval.id}`}
        title={disposal ? `${summary}。${disposal.denialEffect}` : summary}
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true });
          onOpenApproval(approval.id);
        }}
      >
        <strong>{label}</strong>
        <span style={disposal ? { whiteSpace: 'normal', overflowWrap: 'anywhere' } : undefined}>
          {summary}
          {disposal && <small style={{ display: 'block' }}>{disposal.denialDestination}</small>}
        </span>
      </button>
    );
  });
}

export function KanbanBoardPage({
  hosts,
  projects,
  tasks,
  pendingApprovals,
  onOpenApproval,
  unifiedSessions = [],
  onOpenTask,
  onOpenExternal,
  onOpenNewTask,
}: KanbanBoardPageProps) {
  const isMobileTouch = useIsMobileTouch(640);
  const [projectFilter, setProjectFilter] = useState('');
  const [hostFilter, setHostFilter] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [hideEmptyCols, setHideEmptyCols] = useState(true);
  const [includeLocalExternal, setIncludeLocalExternal] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [expandedExtCols, setExpandedExtCols] = useState<Record<string, boolean>>({});
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});
  const [highlightedColKey, setHighlightedColKey] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const filterToggleBtnRef = useRef<HTMLButtonElement | null>(null);
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const hasActiveFilter = Boolean(
    projectFilter || hostFilter || roleFilter || includeLocalExternal || normalizedSearch,
  );
  const activeFilterCount =
    (projectFilter ? 1 : 0) +
    (hostFilter ? 1 : 0) +
    (roleFilter ? 1 : 0) +
    (includeLocalExternal ? 1 : 0) +
    (normalizedSearch ? 1 : 0);

  function resetAllFilters() {
    setProjectFilter('');
    setHostFilter('');
    setRoleFilter('');
    setIncludeLocalExternal(false);
    setSearchQuery('');
  }

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (isMobileTouch && !mobileFiltersOpen) {
      setSearchFocused(false);
    }
  }, [isMobileTouch, mobileFiltersOpen]);

  useEffect(() => {
    const shouldIntercept =
      (isMobileTouch && mobileFiltersOpen) || (searchFocused && Boolean(searchQuery));
    if (!shouldIntercept) return;
    const onKeyCapture = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (hasActiveConfirmArm()) return;
      if (hasOpenKanbanChildPopover()) return;
      if (!isKanbanLayerTopmost(shellRef.current)) return;

      const isSearchActive = searchFocused || document.activeElement === searchInputRef.current;
      if (isSearchActive && searchQuery) {
        e.preventDefault();
        e.stopPropagation();
        setSearchQuery('');
        return;
      }
      if (isMobileTouch && mobileFiltersOpen) {
        e.preventDefault();
        e.stopPropagation();
        setSearchFocused(false);
        setMobileFiltersOpen(false);
        filterToggleBtnRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyCapture, true);
    return () => window.removeEventListener('keydown', onKeyCapture, true);
  }, [isMobileTouch, mobileFiltersOpen, searchFocused, searchQuery]);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const hostNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of hosts) map.set(h.id, h.name);
    return map;
  }, [hosts]);

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      if (t.lifecycleState === 'settled') return false;
      if (projectFilter && t.projectId !== projectFilter) return false;
      if (hostFilter && t.hostId !== hostFilter) return false;
      if (roleFilter && t.role !== roleFilter) return false;
      if (normalizedSearch) {
        const projName = projectNameById.get(t.projectId) ?? t.projectId ?? '';
        const hostName = hostNameById.get(t.hostId) ?? t.hostId ?? '';
        const haystack = [t.title, projName, hostName, t.harness, t.branchName ?? '']
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(normalizedSearch)) return false;
      }
      return true;
    });
  }, [tasks, projectFilter, hostFilter, roleFilter, normalizedSearch, projectNameById, hostNameById]);

  const externalOnlyItems = useMemo(() => {
    return unifiedSessions.filter((u) => {
      if (u.kind !== 'external') return false;
      if (u.lifecycleState === 'settled') return false;
      if (projectFilter && u.projectId !== projectFilter) return false;
      if (hostFilter && u.hostId !== hostFilter) return false;
      if (normalizedSearch) {
        const haystack = [u.title, u.projectLabel ?? '', u.subtitle ?? '', u.harness]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(normalizedSearch)) return false;
      }
      return true;
    });
  }, [unifiedSessions, projectFilter, hostFilter, normalizedSearch]);

  const { childCounts, approvalsByTask, blockersByParent } = useMemo(
    () => groupTaskBlockers(tasks, pendingApprovals),
    [tasks, pendingApprovals],
  );

  const columnsWithItems = useMemo(() => {
    return KANBAN_COLUMNS.map((col) => {
      const colTasks = filteredTasks.filter((t) => col.match(t));
      const colExternal =
        includeLocalExternal && !roleFilter
          ? externalOnlyItems.filter((ext) =>
              col.key === 'running'
                ? Boolean(ext.activeWriting)
                : col.key === 'completed'
                  ? !ext.activeWriting
                  : false,
            )
          : [];
      return { col, colTasks, colExternal, totalCount: colTasks.length + colExternal.length };
    });
  }, [filteredTasks, externalOnlyItems, includeLocalExternal, roleFilter]);

  const visibleColumns = hideEmptyCols
    ? columnsWithItems.filter((c) => c.totalCount > 0)
    : columnsWithItems;
  const hiddenColCount = columnsWithItems.length - visibleColumns.length;

  const urgentSummaryPills = useMemo(() => {
    const priorityOrder = [
      'waiting_approval',
      'plan_review',
      'review',
      'running',
      'session_ended',
      'failed',
      'cancelled',
    ];
    return priorityOrder
      .map((key) => columnsWithItems.find((c) => c.col.key === key))
      .filter((c): c is NonNullable<typeof c> => Boolean(c && c.totalCount > 0));
  }, [columnsWithItems]);

  function jumpToColumn(colKey: string) {
    const el = document.querySelector(`[data-testid="kanban-col-${colKey}"]`);
    el?.scrollIntoView?.({ behavior: 'smooth', inline: 'start', block: 'nearest' });
    setHighlightedColKey(colKey);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedColKey(null);
      highlightTimerRef.current = null;
    }, 1200);
  }

  function handleGridKeyDown(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (
      e.key !== 'ArrowDown' &&
      e.key !== 'ArrowUp' &&
      e.key !== 'Home' &&
      e.key !== 'End' &&
      e.key !== 'ArrowLeft' &&
      e.key !== 'ArrowRight'
    ) {
      return;
    }
    const targetEl = e.target instanceof HTMLElement ? e.target : null;
    const card = targetEl?.closest<HTMLElement>('.cc-kanban-card');
    if (!card) return;
    const col = card.closest<HTMLElement>('.cc-kanban-col');
    if (!col) return;

    const colCards = Array.from(col.querySelectorAll<HTMLElement>('.cc-kanban-card:not([disabled])'));
    const cardIdx = colCards.indexOf(card);
    if (cardIdx < 0) return;

    let nextCard: HTMLElement | null = null;
    if (e.key === 'ArrowDown') {
      nextCard = colCards[Math.min(cardIdx + 1, colCards.length - 1)] ?? null;
    } else if (e.key === 'ArrowUp') {
      nextCard = colCards[Math.max(cardIdx - 1, 0)] ?? null;
    } else if (e.key === 'Home') {
      nextCard = colCards[0] ?? null;
    } else if (e.key === 'End') {
      nextCard = colCards[colCards.length - 1] ?? null;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const nonEmptyCols = Array.from(
        e.currentTarget.querySelectorAll<HTMLElement>('.cc-kanban-col'),
      ).filter((c) => c.querySelector('.cc-kanban-card:not([disabled])') !== null);
      const colIdx = nonEmptyCols.indexOf(col);
      if (colIdx >= 0) {
        const nextColIdx =
          e.key === 'ArrowRight'
            ? Math.min(colIdx + 1, nonEmptyCols.length - 1)
            : Math.max(colIdx - 1, 0);
        const targetCol = nonEmptyCols[nextColIdx];
        if (targetCol && targetCol !== col) {
          const targetCards = Array.from(
            targetCol.querySelectorAll<HTMLElement>('.cc-kanban-card:not([disabled])'),
          );
          nextCard = targetCards[Math.min(cardIdx, targetCards.length - 1)] ?? null;
        }
      }
    }

    e.preventDefault();
    if (nextCard && nextCard !== card) {
      const focusTarget =
        targetEl === card
          ? nextCard
          : nextCard.querySelector<HTMLButtonElement>('.v4-kanban-card-open:not([disabled])') ?? nextCard;
      focusTarget.focus();
      nextCard.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    }
  }

  return (
    <div ref={shellRef} className="v4-kanban-shell">
      <div className="v4-kanban-topbar">
        <div className="v4-kanban-head-row">
          <div className="v4-kanban-heading">
            <h1 className="v4-kanban-title">并行任务看板</h1>
            {!isMobileTouch && (
              <p className="v4-kanban-sub">
                9 列自动随任务生命周期流转 · 区分验收待审查/会话结束/取消 · 点击任意卡片进入处理（托管任务独立 Worktree 并发运行）
              </p>
            )}
          </div>
          {isMobileTouch && (
            <div className="v4-kanban-mob-actions">
              <button
                ref={filterToggleBtnRef}
                type="button"
                className={`v5-mob-icon-btn cc-kanban-filter-toggle ${mobileFiltersOpen || activeFilterCount > 0 ? 'active' : ''}`}
                aria-expanded={mobileFiltersOpen}
                aria-label="筛选看板任务"
                onClick={() => setMobileFiltersOpen((v) => !v)}
              >
                <FilterFunnelIcon size={16} />
                {activeFilterCount > 0 && (
                  <span className="cc-icon-badge-dot mono">{activeFilterCount}</span>
                )}
              </button>
              <button
                type="button"
                className="v5-mob-icon-btn cc-kanban-add-icon"
                aria-label="新建任务"
                onClick={onOpenNewTask}
              >
                <PlusIcon size={17} />
              </button>
            </div>
          )}
        </div>
        {(!isMobileTouch || mobileFiltersOpen) && (
          <div
            className="v4-kanban-filters"
            data-escape-trap={isMobileTouch && mobileFiltersOpen ? 'true' : undefined}
          >
            <div className="v4-kanban-search-wrap">
              <SearchIcon size={13} className="v4-kanban-search-icon" />
              <input
                ref={searchInputRef}
                type="text"
                className="cc-input v4-kanban-search-input"
                aria-label="按关键字搜索看板任务"
                placeholder="搜索任务 / 项目 / 主机 / 分支…"
                value={searchQuery}
                data-escape-trap={searchFocused && Boolean(searchQuery) ? 'true' : undefined}
                onFocus={() => setSearchFocused(true)}
                onBlur={() => setSearchFocused(false)}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Escape') {
                    if (
                      !e.defaultPrevented &&
                      searchQuery &&
                      !hasActiveConfirmArm() &&
                      !hasOpenKanbanChildPopover() &&
                      isKanbanLayerTopmost(shellRef.current)
                    ) {
                      e.preventDefault();
                      e.stopPropagation();
                      setSearchQuery('');
                    }
                  } else if (e.key === 'Enter') {
                    e.preventDefault();
                  }
                }}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="v4-kanban-search-clear"
                  aria-label="清空看板搜索"
                  onClick={() => {
                    setSearchQuery('');
                    searchInputRef.current?.focus();
                  }}
                >
                  <CloseIcon size={11} />
                </button>
              )}
            </div>
            <StudioSelect
              ariaLabel="按项目筛选"
              className="v4-kanban-select"
              value={projectFilter}
              onChange={setProjectFilter}
              options={[
                { value: '', label: '全部项目' },
                ...projects.map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
            <StudioSelect
              ariaLabel="按主机筛选"
              className="v4-kanban-select"
              value={hostFilter}
              onChange={setHostFilter}
              options={[
                { value: '', label: '全部主机' },
                ...hosts
                  .filter((h) => !h.revokedAt)
                  .map((h) => ({ value: h.id, label: h.name })),
              ]}
            />
            <StudioSelect
              ariaLabel="按角色筛选"
              className="v4-kanban-select"
              value={roleFilter}
              onChange={setRoleFilter}
              options={[
                { value: '', label: '全部角色' },
                ...(Object.keys(ROLE_META) as StandardRole[]).map((rk) => ({
                  value: rk,
                  label: ROLE_META[rk].label,
                })),
              ]}
            />
            {externalOnlyItems.length > 0 && onOpenExternal && (
              <button
                type="button"
                className={`v4-kanban-filter-chip ${includeLocalExternal && !roleFilter ? 'active' : ''}`}
                aria-pressed={includeLocalExternal && !roleFilter}
                disabled={Boolean(roleFilter)}
                title={
                  roleFilter
                    ? '本地会话无角色标签，清空「按角色筛选」后可显示本地会话'
                    : '在看板中一并显示宿主机未接管的本地 CLI 历史会话'
                }
                onClick={() => setIncludeLocalExternal((v) => !v)}
              >
                含本地会话 ({externalOnlyItems.length})
                {roleFilter ? ' · 角色筛选下不可用' : ''}
              </button>
            )}
            <button
              type="button"
              className={`v4-kanban-filter-chip ${hideEmptyCols ? 'active' : ''}`}
              aria-pressed={hideEmptyCols}
              title="隐藏当前没有任务的空列"
              onClick={() => setHideEmptyCols((v) => !v)}
            >
              隐藏空列{hideEmptyCols && hiddenColCount > 0 ? ` (${hiddenColCount})` : ''}
            </button>
            {hasActiveFilter && (
              <button
                type="button"
                className="v4-kanban-filter-chip"
                onClick={resetAllFilters}
              >
                重置筛选
              </button>
            )}
            {!isMobileTouch && (
              <Button type="button" variant="primary" size="sm" onClick={onOpenNewTask}>
                <PlusIcon size={12} /> 新建任务
              </Button>
            )}
          </div>
        )}
        {isMobileTouch && urgentSummaryPills.length > 0 && (
          <div className="v4-kanban-summary-strip" aria-label="关键状态快跳">
            {urgentSummaryPills.map(({ col, totalCount }) => (
              <button
                key={col.key}
                type="button"
                className={`v4-kanban-summary-pill tone-${col.tone}`}
                onClick={() => jumpToColumn(col.key)}
              >
                <span className={`v4-kanban-dot tone-${col.tone}`} />
                <span>{col.label}</span>
                <strong className="mono">{totalCount}</strong>
              </button>
            ))}
          </div>
        )}
      </div>

      <div
        className={`cc-kanban-grid ${visibleColumns.length > 0 && visibleColumns.length <= 3 ? 'is-compact-lanes' : ''}`}
        data-testid="kanban-board"
        onKeyDown={handleGridKeyDown}
      >
        {hideEmptyCols && visibleColumns.length === 0 ? (
          <div className="v4-kanban-all-empty">
            <div>
              {hasActiveFilter
                ? '当前筛选条件下暂无匹配任务'
                : '当前暂无活跃托管任务，点击「新建任务」即可在独立 Worktree 启动并行会话'}
            </div>
            <div className="v4-kanban-all-empty-actions">
              {hasActiveFilter && (
                <button
                  type="button"
                  className="v4-kanban-filter-chip active"
                  onClick={resetAllFilters}
                >
                  重置筛选
                </button>
              )}
              {externalOnlyItems.length > 0 && onOpenExternal && !includeLocalExternal && !roleFilter && (
                <button
                  type="button"
                  className="v4-kanban-filter-chip"
                  onClick={() => setIncludeLocalExternal(true)}
                >
                  显示本地会话 ({externalOnlyItems.length})
                </button>
              )}
              <button
                type="button"
                className="v4-kanban-filter-chip"
                onClick={() => setHideEmptyCols(false)}
              >
                显示全部 {KANBAN_COLUMNS.length} 列
              </button>
              <Button type="button" size="sm" variant="primary" onClick={onOpenNewTask}>
                <PlusIcon size={12} /> 新建任务
              </Button>
            </div>
          </div>
        ) : (
          visibleColumns.map(
          ({ col, colTasks, colExternal, totalCount }) => {
            const isExtExpanded = Boolean(expandedExtCols[col.key]);
            const visibleExternal = isExtExpanded ? colExternal : colExternal.slice(0, 30);
            const hiddenExtCount = Math.max(0, colExternal.length - visibleExternal.length);
            return (
            <section
              key={col.key}
              className={`cc-kanban-col ${totalCount === 0 ? 'is-empty' : 'has-items'}${highlightedColKey === col.key ? ' is-jump-highlight' : ''}`}
              data-testid={`kanban-col-${col.key}`}
            >
              <div className="v4-kanban-col-head">
                <span className={`v4-kanban-dot tone-${col.tone}`} />
                <span className="v4-kanban-col-title">{col.label}</span>
                <span className="v4-kanban-col-count mono">{totalCount}</span>
              </div>

              <div className="v4-kanban-col-list">
                {totalCount === 0 ? (
                  <div className="v4-kanban-empty">暂无任务</div>
                ) : (
                  <>
                    {colTasks.map((t) => {
                      const roleInfo = getRoleMeta(t.role);
                      const childCount = childCounts.get(t.id) ?? 0;
                      const blockers = blockersByParent.get(t.id) ?? [];
                      const expanded = Boolean(expandedParents[t.id]);
                      const displayTitle = t.title.replace(/^\[接管\]\s*/, '');
                      const acceptance = resolveTaskAcceptance(t);
                      const roundText = acceptance
                        ? acceptance.currentRound > 0
                          ? `第 ${acceptance.currentRound}/${acceptance.maxRounds || 5} 轮`
                          : acceptance.status === 'armed'
                            ? `待触发（上限 ${acceptance.maxRounds || 5} 轮）`
                            : ''
                        : '';
                      const reviewerMeta = acceptance
                        ? [acceptance.reviewerHarness, acceptance.reviewerModel]
                            .filter(Boolean)
                            .join(' / ')
                        : '';
                      const reviewerName =
                        acceptance?.reviewerTitle || acceptance?.reviewerTaskId || '';
                      const reviewerText = acceptance
                        ? `${reviewerName || '待分配'}${
                            acceptance.reviewerTitle && acceptance.reviewerTaskId
                              ? ` (${acceptance.reviewerTaskId})`
                              : ''
                          }${reviewerMeta ? ` · ${reviewerMeta}` : ''}`
                        : '';
                      const verdictDetail = acceptance
                        ? acceptance.verdictSummary ||
                          (acceptance.verdict && acceptance.verdict !== acceptance.status
                            ? verdictStatusLabel(acceptance.verdict)
                            : '')
                        : '';
                      const verdictText = acceptance
                        ? verdictDetail
                          ? `${acceptanceStatusLabel(acceptance.status)} · ${verdictDetail}`
                          : acceptanceStatusLabel(acceptance.status)
                        : '';
                      const escalationReason = acceptance
                        ? acceptance.escalationReason ||
                          (acceptance.status === 'escalated'
                            ? '验收官升级或达到最大返工轮次'
                            : null)
                        : null;
                      return (
                        <article key={t.id} className="cc-kanban-card" tabIndex={-1}>
                          <button type="button" className="v4-kanban-card-open" onClick={() => onOpenTask(t.id)}>
                            <span className="v4-kanban-card-top">
                              {roleInfo && (
                                <span
                                  className={`cc-role-avatar ${roleInfo.className}`}
                                  title={roleInfo.label}
                                  aria-label={roleInfo.label}
                                >
                                  {roleInfo.short}
                                </span>
                              )}
                              <strong className="v4-kanban-card-title">{displayTitle}</strong>
                            </span>

                            <span className="v4-kanban-card-tags">
                              <HarnessBadge kind={t.harness} />
                              {t.teamTemplateId && <Badge tone="purple">团队</Badge>}
                              {t.queuedOffline && <Badge tone="amber">离线排队</Badge>}
                              {childCount > 0 && <Badge tone="blue">{childCount} 子任务</Badge>}
                              {t.parentTaskId && <Badge>子任务</Badge>}
                              {acceptance && (
                                <Badge tone={acceptanceBadgeTone(acceptance.status)}>
                                  {acceptanceStatusLabel(acceptance.status)}
                                </Badge>
                              )}
                              {col.key === 'session_ended' && <Badge>可继续</Badge>}
                            </span>

                            <span className="v4-kanban-card-foot">
                              <span className="v4-kanban-card-proj">
                                {projectNameById.get(t.projectId) || t.projectId}
                                {hostNameById.get(t.hostId) ? ` · ${hostNameById.get(t.hostId)}` : ''}
                              </span>
                              <span className="v4-kanban-card-branch mono">
                                {formatShortTime(t.updatedAt)}
                              </span>
                            </span>
                          </button>
                          {acceptance && (
                            <div
                              className="v4-kanban-blockers"
                              data-testid={`kanban-acceptance-${t.id}`}
                              aria-label="验收契约摘要"
                            >
                              <strong>
                                验收 · {acceptanceStatusLabel(acceptance.status)}
                                {roundText ? ` · ${roundText}` : ''}
                              </strong>
                              <div className="v4-kanban-blocker">
                                <span style={{ overflowWrap: 'anywhere' }}>
                                  验收人：{reviewerText}
                                </span>
                                <span style={{ overflowWrap: 'anywhere' }}>
                                  裁决：{verdictText}
                                </span>
                                {escalationReason && (
                                  <span style={{ overflowWrap: 'anywhere' }}>
                                    升级原因：{escalationReason}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                          <ApprovalActions approvals={approvalsByTask.get(t.id)} onOpenApproval={onOpenApproval} />
                          {blockers.length > 0 && (
                            <div className="v4-kanban-blockers">
                              <strong>阻塞子任务 · {blockers.length}</strong>
                              {(expanded ? blockers : blockers.slice(0, 2)).map((child) => {
                                const items = approvalsByTask.get(child.id);
                                return (
                                  <div key={child.id} className="v4-kanban-blocker">
                                    <button type="button" onClick={() => onOpenTask(child.id)}>
                                      <strong>{getRoleMeta(child.role)?.label ?? (child.role ? '未知角色' : '未标角色')}</strong>
                                      <span>{child.title.replace(/^\[接管\]\s*/, '')}</span>
                                      {(!items || !onOpenApproval) && (
                                        <small>{child.status === 'plan_review' ? '计划待确认' : '待审批'}</small>
                                      )}
                                    </button>
                                    <ApprovalActions approvals={items} onOpenApproval={onOpenApproval} />
                                  </div>
                                );
                              })}
                              {blockers.length > 2 && (
                                <button
                                  type="button"
                                  aria-expanded={expanded}
                                  onClick={() => setExpandedParents((prev) => ({ ...prev, [t.id]: !expanded }))}
                                >
                                  {expanded ? '收起' : `展开其余 ${blockers.length - 2} 项`}
                                </button>
                              )}
                            </div>
                          )}
                        </article>
                      );
                    })}

                    {visibleExternal.map((ext) => (
                      <button
                        key={ext.key}
                        type="button"
                        className="cc-kanban-card is-external"
                        onClick={() => onOpenExternal?.(ext.id)}
                      >
                        <div className="v4-kanban-card-top">
                          <strong className="v4-kanban-card-title">{ext.title}</strong>
                        </div>
                        <div className="v4-kanban-card-tags">
                          <HarnessBadge kind={ext.harness} />
                          <span className="v3-origin-tag">本地续聊</span>
                        </div>
                        <div className="v4-kanban-card-foot">
                          <span className="v4-kanban-card-proj">{ext.projectLabel}</span>
                          <span className="v4-kanban-card-branch mono">{ext.subtitle}</span>
                        </div>
                      </button>
                    ))}
                    {colExternal.length > 30 && (
                      <button
                        type="button"
                        className="cc-mini-btn"
                        style={{ width: '100%', justifyContent: 'center' }}
                        onClick={() =>
                          setExpandedExtCols((prev) => ({ ...prev, [col.key]: !prev[col.key] }))
                        }
                      >
                        {isExtExpanded
                          ? `收起本地会话（保留前 30 条）`
                          : `还有 ${hiddenExtCount} 条本地会话未显示 · 展开全部`}
                      </button>
                    )}
                  </>
                )}
              </div>
            </section>
            );
          })
        )}
      </div>
    </div>
  );
}
