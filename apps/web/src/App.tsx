import type {
  ApprovalDecisionKind,
  HarnessKind,
  HostStatusEvent,
  ModelsReportPayload,
  PermissionLevel,
} from '@cc-agent/protocol';
import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppShell, checkMobileDrawerMode } from './components/layout/AppShell';
import {
  HostOfflineNotifications,
  reconcileHostNotifications,
  type HostNotificationItem,
} from './components/ui/HostOfflineNotifications';
import {
  ToastHost,
  defaultToastDuration,
  inferToastTone,
  type ShowToastOptions,
  type ToastItem,
} from './components/ui/ToastHost';
import { CloseIcon } from './components/ui/icons';
import { ConfirmModal, hasActiveConfirmArm } from './components/ui/ConfirmArm';
import { Banner, Button } from './components/ui/primitives';
import { ApprovalSheet, type ApprovalItem } from './features/approvals/ApprovalSheet';
import { AutomationsUsagePage } from './features/automations/AutomationsUsagePage';
import { FeedbackFloatingButton } from './features/feedback/FeedbackFloatingButton';
import { FeedbackModal } from './features/feedback/FeedbackModal';
import { SubscriptionQuotaDashboard } from './features/quotas/SubscriptionQuotaDashboard';
import './features/quotas/quotas-dashboard.css';
import { UsageAnalyticsPage } from './features/usage/UsageAnalyticsPage';
import { LoginPage } from './features/auth/LoginPage';
import { JumpPaletteModal, type JumpPaletteMode } from './features/modals/JumpPaletteModal';
import { SettingsModal, type SettingsModalTab } from './features/modals/SettingsModal';
import { ShortcutsHelpModal } from './features/modals/ShortcutsHelpModal';
import { PlanApprovalPage } from './features/plans/PlanApprovalPage';
import { AddProjectModal } from './features/projects/AddProjectModal';
import { DiffReviewView } from './features/review/DiffReviewView';
import { NewTaskModal } from './features/tasks/NewTaskModal';
import { TaskTimelinePage } from './features/timeline/TaskTimelinePage';
import {
  buildUnifiedSessions,
  matchExternalToProject,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from './features/workbench/sessionGrouping';
import {
  canBatchSettleSession,
  RESIDENT_LIFECYCLE_REASON,
  SidebarLifecycleContext,
} from './features/workbench/ThreadSidebar';
import { approvalDecisionConflict } from './features/workbench/timeline/StructuredCards';
import { redactQuestionDecisionNoteForLocal } from './features/workbench/timeline/structuredTools';
import { WorkbenchPage, type WorkspaceCommandRequest } from './features/workbench/WorkbenchPage';
import {
  hasLiveGap,
  insertLiveEvent,
  liveEventId,
  mergeTimelineEvents,
  type TaskEventItem,
} from './features/workbench/timeline/timelineModel';
import { TimelineHydrationContext } from './features/workbench/timeline/useTimelineFollow';
import {
  areQueueItemsEqual,
  attachQueueRevision,
  readQueueRevision,
  reconcileQueueDetailSnapshot,
  reconcileQueueMutationSnapshot,
  type QueueSyncRecord,
} from './features/workbench/composer/QueueTray';
import { useWorkspaceFocusCycle } from './lib/useWorkspaceFocusCycle';
import { WorkflowPage } from './features/workflows/WorkflowPage';
import {
  ApiError,
  approvalsApi,
  authApi,
  externalApi,
  hostsApi,
  isScratchChatProject,
  learningsApi,
  modelChannelsApi,
  modelsApi,
  projectsApi,
  quotasApi,
  subscribeAuthExpired,
  tasksApi,
  type AuthUser,
  type ExternalSessionItem,
  type FeedbackClientContext,
  type FeedbackReportItem,
  type FeedbackSummaryCounts,
  type HostItem,
  type ModelChannelItem,
  type ProjectItem,
  type QuotaStateItem,
  type StoredHarnessCatalogItem,
  type TaskDetailResponse,
  type TaskHistoryPageResponse,
  type TaskItem,
  type ThreadCheckpointItem,
  type ThreadQueueItem,
  type WorktreeSetupProgressItem,
} from './lib/api';
import {
  DEFAULT_THEME_MODE,
  getNextThemePreset,
  getThemeColorMeta,
  getThemePresetDefinition,
  isDharmaLightTheme,
  normalizeThemePreset,
  THEME_PRESET_STORAGE_KEY,
  type ThemePreset,
} from './lib/theme';
import { WsSupervisor, type WsPhaseSnapshot } from './lib/wsSupervisor';
import { getLocalPermissionLabel } from './lib/localPermissions';
import { useLiveModelTps } from './lib/useLiveModelTps';
import { ModelRefreshScopeContext, type ModelRefreshScope } from './lib/modelCatalog';
import { formatUiError } from './lib/uiError';
import { CHILD_DISMISSIBLE_POPOVER_SELECTOR, useModalFocus } from './lib/useModalFocus';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isMobileTouchViewport,
  useBackDismiss,
  useVisualViewport,
} from './lib/mobileTouch';

type SecondaryModalView =
  | 'automations'
  | 'workflows'
  | 'subscriptions'
  | 'usage'
  | 'plan'
  | 'timeline'
  | 'diff'
  | null;

/**
 * Inherit the currently active non-scratch project when creating a new thread
 * (matching Codex Desktop & T3 Code project-scoped new thread ergonomics).
 */
export function resolveInheritedNewThreadProjectId(params: {
  selection: WorkbenchSelection;
  tasks: ReadonlyArray<TaskItem>;
  externalSessions: ReadonlyArray<ExternalSessionItem>;
  projects: ProjectItem[];
}): string | null {
  const selectable = params.projects.filter((p) => !isScratchChatProject(p));
  const sel = params.selection;
  if (sel.kind === 'task') {
    const taskId = sel.id;
    const task = params.tasks.find((t) => t.id === taskId);
    if (task && selectable.some((p) => p.id === task.projectId)) {
      return task.projectId;
    }
    return null;
  }
  if (sel.kind === 'external') {
    const extId = sel.id;
    const ext = params.externalSessions.find((e) => e.id === extId);
    if (!ext) return null;
    return matchExternalToProject(ext, selectable).project?.id ?? null;
  }
  const pid = sel.projectId;
  return pid && selectable.some((p) => p.id === pid) ? pid : null;
}

function loadJsonArray(key: string): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function loadJsonRecord<T>(key: string): Record<string, T> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, T>)
      : {};
  } catch {
    return {};
  }
}

type LifecycleChange = { pinned?: boolean; lifecycleState?: 'active' | 'settled' };
type LifecycleFields = Partial<Pick<TaskItem, 'pinnedAt' | 'pinOrder' | 'lifecycleState' | 'isResident' | 'residentKind' | 'updatedAt'>>;
type LifecycleField = keyof LifecycleFields;
type LifecycleSnapshot = { fields: LifecycleFields; versions: Partial<Record<LifecycleField, number>> };
type LifecycleOperation = { optimistic: LifecycleFields; label: string; slow: boolean };
type SelectionReturn = { previous: WorkbenchSelection; fallback: WorkbenchSelection };

function selectionMatchesSession(selection: WorkbenchSelection, item: UnifiedSessionItem) {
  return selection.kind === item.kind && selection.id === item.id;
}

export type TimelineDetail = TaskDetailResponse & {
  approvals: ApprovalItem[];
  hydratedIds?: ReadonlyMap<string, string>;
};

type ApprovalPatch = Pick<ApprovalItem, 'status'> &
  Partial<Pick<ApprovalItem, 'decisionNote' | 'resolvedAt' | 'readbackPending'>>;
type ApprovalOverride = {
  patch: ApprovalPatch;
  taskId?: string | null;
  awaitingList: boolean;
  awaitingDetail: boolean;
  gone?: boolean;
};

const LIVE_INTERNAL_USER_PROMPT_RE =
  /^\s*(?:\[(?:SUBTASK_EVENT|SUBTASK_RESULT|SUPERVISOR_WAKE|SUPERVISOR_REQUEST_CHANGES|TEAM_ORCHESTRATOR|PLAN_APPROVED|CROSS_SESSION|ACCEPTANCE_|SKILL:|GOAL_MODE_CONTRACT|GOAL_CONTINUE|WORKFLOW_[A-Z0-9_]+|CC-AGENT PERSONAL ASSISTANT|CC-AGENT SELF-EVOLUTION FOUNDATION|系统自动续接|云端|人工确认回执|ROLE:[A-Z0-9_-]+)|【(?:CC-AGENT 定时|CC-AGENT 自优化管家|通用项目自优化|6\s*角色多\s*Agent\s*自优化|6\s*角色大问题并行修复|全仓深度广度扫描|防技能误触发约束|云端全局定时|云端防停守护|人工确认回执)|<SYSTEM_MESSAGE>|<codex_delegation\b|>\s*\*\*主控委托任务\*\*)/i;

export function mergeRefreshedTaskDetail(
  prev: TimelineDetail | null | undefined,
  fresh: TaskDetailResponse,
  buffered: TaskEventItem[] = [],
): TimelineDetail {
  if (!prev || prev.task.id !== fresh.task.id) {
    if (buffered.length === 0) return fresh;
    const { events, hydratedIds } = mergeTimelineEvents(buffered, fresh.events);
    return { ...fresh, events, hydratedIds };
  }

  const tm = mergeTimelineEvents(prev.events, fresh.events, prev.hydratedIds);
  let events = tm.events;
  let preservedOlderPrefix = tm.preservedOlderPrefix;
  const hydratedIds = tm.hydratedIds;
  let nextGaps = [...(prev.eventGaps ?? [])];

  if (fresh.events.length > 0 && prev.events.length > 0) {
    const freshIds = new Set(fresh.events.map((e) => e.id));
    const freshNegSeqs = new Set<number>();
    const freshPosRangeBySession = new Map<string, { min: number; max: number }>();
    for (const e of fresh.events) {
      if (e.seq < 0) {
        freshNegSeqs.add(e.seq);
      } else if (e.seq > 0) {
        const sk = e.sessionId ?? '';
        const cur = freshPosRangeBySession.get(sk);
        if (!cur) {
          freshPosRangeBySession.set(sk, { min: e.seq, max: e.seq });
        } else {
          if (e.seq < cur.min) cur.min = e.seq;
          if (e.seq > cur.max) cur.max = e.seq;
        }
      }
    }

    const overlapsFresh = (e: TaskDetailResponse['events'][number]): boolean => {
      if (freshIds.has(e.id)) return true;
      if (e.seq < 0 && freshNegSeqs.has(e.seq)) return true;
      if (e.seq > 0) {
        const range = freshPosRangeBySession.get(e.sessionId ?? '');
        if (range && e.seq >= range.min && e.seq <= range.max) return true;
      }
      return false;
    };

    if (!preservedOlderPrefix) {
      const overlapIdx = prev.events.findIndex(overlapsFresh);
      if (overlapIdx > 0) {
        const tmIds = new Set(events.map((e) => e.id));
        const olderPrefix = prev.events
          .slice(0, overlapIdx)
          .filter((e) => !overlapsFresh(e) && !tmIds.has(e.id));
        if (olderPrefix.length > 0) {
          events = [...olderPrefix, ...events];
          preservedOlderPrefix = true;
        }
      } else if (overlapIdx === -1 && fresh.eventsPagination?.hasMore) {
        const prevLast = prev.events[prev.events.length - 1]!;
        const freshFirst = fresh.events[0]!;
        const prevLastTs = Date.parse(prevLast.createdAt) || 0;
        const freshFirstTs = Date.parse(freshFirst.createdAt) || 0;
        if (prevLastTs > 0 && freshFirstTs >= prevLastTs) {
          const prevIds = new Set(prev.events.map((e) => e.id));
          events = [...prev.events, ...events.filter((e) => !prevIds.has(e.id))];
          preservedOlderPrefix = true;
          const gapId = `gap:${prevLast.id}->${freshFirst.id}`;
          if (!nextGaps.some((g) => g.beforeEventId === freshFirst.id || g.id === gapId)) {
            nextGaps.push({
              id: gapId,
              afterEventId: prevLast.id,
              beforeEventId: freshFirst.id,
              cursor: `ev:${freshFirst.id}`,
            });
          }
        } else {
          nextGaps = [];
        }
      }
    }
  } else {
    nextGaps = [];
  }

  if (nextGaps.length > 0) {
    const mergedIds = new Set(events.map((e) => e.id));
    nextGaps = nextGaps.filter(
      (g) => mergedIds.has(g.afterEventId) && mergedIds.has(g.beforeEventId),
    );
  }

  const prevPag = prev.eventsPagination;
  const freshPag = fresh.eventsPagination;
  let mergedPagination = freshPag;
  if (preservedOlderPrefix && prevPag) {
    mergedPagination = {
      ...prevPag,
      totalEvents: Math.max(prevPag.totalEvents, freshPag?.totalEvents ?? events.length),
    };
  } else if (
    prevPag &&
    freshPag?.nextCursor === 'ext:initial' &&
    (prevPag.nextCursor !== 'ext:initial' || !prevPag.hasMore)
  ) {
    mergedPagination = {
      ...prevPag,
      totalEvents: Math.max(prevPag.totalEvents, freshPag.totalEvents),
    };
  }

  return {
    ...fresh,
    events,
    hydratedIds,
    ...(mergedPagination ? { eventsPagination: mergedPagination } : {}),
    ...(nextGaps.length > 0 ? { eventGaps: nextGaps } : {}),
  };
}

export function applyTaskHistoryPage<T extends TaskDetailResponse>(
  prev: T | null,
  taskId: string,
  page: TaskHistoryPageResponse,
  meta?: { fillGapId?: string },
): T | null {
  if (!prev || prev.task.id !== taskId) return prev;
  if (page.kind === 'imported') {
    return {
      ...prev,
      eventsPagination: {
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
        totalEvents: prev.eventsPagination?.totalEvents ?? prev.events.length,
        historyTruncatedByHost: page.historyTruncatedByHost,
      },
    };
  }

  const existingIds = new Set(prev.events.map((e) => e.id));
  const incoming = page.events.filter((e) => !existingIds.has(e.id));
  let nextGaps = [...(prev.eventGaps ?? [])];

  // 1) Filling a mid-timeline gap created by anchor-jump or WS reconnect
  if (meta?.fillGapId) {
    const gapIdx = nextGaps.findIndex((g) => g.id === meta.fillGapId);
    if (gapIdx >= 0) {
      const gap = nextGaps[gapIdx]!;
      const beforePos = prev.events.findIndex((e) => e.id === gap.beforeEventId);
      const nextEvents =
        incoming.length > 0 && beforePos >= 0
          ? [...prev.events.slice(0, beforePos), ...incoming, ...prev.events.slice(beforePos)]
          : incoming.length > 0
            ? [...incoming, ...prev.events]
            : prev.events;

      const closed =
        Boolean(page.gapFilled) ||
        !page.hasMore ||
        !page.nextCursor ||
        incoming.length === 0 ||
        existingIds.has(page.events[0]?.id ?? '');

      if (closed) {
        nextGaps.splice(gapIdx, 1);
      } else {
        const newBeforeId = incoming[0]!.id;
        nextGaps[gapIdx] = {
          ...gap,
          id: `gap:${gap.afterEventId}->${newBeforeId}`,
          beforeEventId: newBeforeId,
          cursor: page.nextCursor!,
        };
      }
      return {
        ...prev,
        events: nextEvents,
        eventGaps: nextGaps.length > 0 ? nextGaps : undefined,
      };
    }
  }

  // 2) Direct jump to an unloaded historical turn (`mode === 'anchor'`)
  if (page.mode === 'anchor') {
    if (incoming.length === 0) return prev;
    const incomingLast = incoming[incoming.length - 1]!;
    const incomingLastTs = Date.parse(incomingLast.createdAt) || 0;
    const insertBeforeIdx = prev.events.findIndex(
      (e) => (Date.parse(e.createdAt) || 0) > incomingLastTs,
    );

    if (insertBeforeIdx === 0 || prev.events.length === 0) {
      const nextEvents = [...incoming, ...prev.events];
      if (
        page.hasGapAfter &&
        prev.events.length > 0 &&
        !page.events.some((e) => e.id === prev.events[0]!.id)
      ) {
        const prevFirst = prev.events[0]!;
        const gapId = `gap:${incomingLast.id}->${prevFirst.id}`;
        if (!nextGaps.some((g) => g.beforeEventId === prevFirst.id)) {
          nextGaps.unshift({
            id: gapId,
            afterEventId: incomingLast.id,
            beforeEventId: prevFirst.id,
            cursor: `ev:${prevFirst.id}`,
          });
        }
      }
      return {
        ...prev,
        events: nextEvents,
        eventGaps: nextGaps.length > 0 ? nextGaps : undefined,
        eventsPagination: {
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
          totalEvents: Math.max(page.totalEvents, prev.eventsPagination?.totalEvents ?? nextEvents.length),
          historyTruncatedByHost: page.historyTruncatedByHost,
        },
      };
    }

    // Inserted between two existing windows
    const pos = insertBeforeIdx > 0 ? insertBeforeIdx : prev.events.length;
    const prevNeighbor = pos > 0 ? prev.events[pos - 1]! : null;
    const nextNeighbor = pos < prev.events.length ? prev.events[pos]! : null;
    const nextEvents = [...prev.events.slice(0, pos), ...incoming, ...prev.events.slice(pos)];
    nextGaps = nextGaps.filter(
      (g) => !(prevNeighbor && nextNeighbor && g.afterEventId === prevNeighbor.id && g.beforeEventId === nextNeighbor.id),
    );
    if (prevNeighbor) {
      const firstIn = incoming[0]!;
      nextGaps.push({
        id: `gap:${prevNeighbor.id}->${firstIn.id}`,
        afterEventId: prevNeighbor.id,
        beforeEventId: firstIn.id,
        cursor: `ev:${firstIn.id}`,
      });
    }
    if (nextNeighbor && page.hasGapAfter && !page.events.some((e) => e.id === nextNeighbor.id)) {
      nextGaps.push({
        id: `gap:${incomingLast.id}->${nextNeighbor.id}`,
        afterEventId: incomingLast.id,
        beforeEventId: nextNeighbor.id,
        cursor: `ev:${nextNeighbor.id}`,
      });
    }
    return {
      ...prev,
      events: nextEvents,
      eventGaps: nextGaps.length > 0 ? nextGaps : undefined,
    };
  }

  // 3) Standard backward prepend at the top of the timeline
  return {
    ...prev,
    events: incoming.length > 0 ? [...incoming, ...prev.events] : prev.events,
    eventsPagination: {
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
      totalEvents: Math.max(page.totalEvents, prev.eventsPagination?.totalEvents ?? 0),
      historyTruncatedByHost: page.historyTruncatedByHost,
    },
  };
}

export function App() {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    try {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem('cc_theme') : null;
      return saved === 'dark' ? 'dark' : DEFAULT_THEME_MODE;
    } catch {
      return DEFAULT_THEME_MODE;
    }
  });
  const [themePreset, setThemePreset] = useState<ThemePreset>(() => {
    try {
      const saved =
        typeof localStorage !== 'undefined' ? localStorage.getItem(THEME_PRESET_STORAGE_KEY) : null;
      return normalizeThemePreset(saved);
    } catch {
      return normalizeThemePreset(null);
    }
  });
  const [loading, setLoading] = useState(true);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [hosts, setHosts] = useState<HostItem[]>([]);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [approvals, setApprovals] = useState<ApprovalItem[]>([]);
  const [externalSessions, setExternalSessions] = useState<ExternalSessionItem[]>([]);
  const [modelCatalogs, setModelCatalogs] = useState<StoredHarnessCatalogItem[]>([]);
  const [modelChannels, setModelChannels] = useState<ModelChannelItem[]>([]);
  const [quotas, setQuotas] = useState<QuotaStateItem[]>([]);
  const [worktreeProgressByTask, setWorktreeProgressByTask] = useState<
    Record<string, WorktreeSetupProgressItem>
  >({});
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  const [modelRefreshScopes, setModelRefreshScopes] = useState<
    ReadonlyArray<ModelRefreshScope & { token: number }>
  >([]);
  const modelRefreshScopeTokenRef = useRef(1);
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selection, setSelection] = useState<WorkbenchSelection>({ kind: 'new', projectId: null });
  const [taskDetail, setTaskDetail] = useState<TimelineDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Keep the last usable list on refresh. Only the first snapshot owns the loading / retry UI.
  const [workspaceInit, setWorkspaceInit] = useState<'loading' | 'ready' | { error: string }>('loading');
  const workspaceError = typeof workspaceInit === 'object' ? workspaceInit.error : null;
  const [authExpiredNotice, setAuthExpiredNotice] = useState(false);
  const [activeApprovalId, setActiveApprovalId] = useState<string | null>(null);
  const [decidingApprovalId, setDecidingApprovalId] = useState<string | null>(null);
  const pendingApprovals = useMemo(() => approvals.filter((a) => a.status === 'pending'), [approvals]);
  const activeApproval = useMemo(
    () => approvals.find((a) => a.id === activeApprovalId) ?? null,
    [approvals, activeApprovalId],
  );

  // Local fallbacks for not-yet-resumed external threads (pin/settle/visited/snooze/custom title)
  const [localPinnedKeys, setLocalPinnedKeys] = useState<string[]>(() => loadJsonArray('cc_pinned_sessions'));
  const [localSettledKeys, setLocalSettledKeys] = useState<string[]>(() => loadJsonArray('cc_settled_ext_v3'));
  const [visitedAtByKey, setVisitedAtByKey] = useState<Record<string, number>>(() =>
    loadJsonRecord<number>('cc_visited_v3'),
  );
  const [snoozedUntilByKey, setSnoozedUntilByKey] = useState<Record<string, number>>(() =>
    loadJsonRecord<number>('cc_snoozed_v3'),
  );
  const [customTitlesByKey, setCustomTitlesByKey] = useState<Record<string, string>>(() =>
    loadJsonRecord<string>('cc_custom_titles_v3'),
  );
  const [pendingDroppedFiles, setPendingDroppedFiles] = useState<{ files: File[]; seq: number } | null>(
    null,
  );

  // Modals & Toasts
  const [sidebarCollapsed, setSidebarCollapsed] = useState(checkMobileDrawerMode);
  const desktopSidebarCollapsedRef = useRef(false);
  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      if (!checkMobileDrawerMode()) {
        desktopSidebarCollapsedRef.current = next;
      }
      return next;
    });
  }, []);
  const [newTaskOpen, setNewTaskOpen] = useState(false);
  const [newTaskDefaultProjectId, setNewTaskDefaultProjectId] = useState<string | null>(null);
  const [injectedProjectSelection, setInjectedProjectSelection] = useState<{
    projectId: string;
    hostId: string;
    seq: number;
  } | null>(null);
  const [addProjectOpen, setAddProjectOpen] = useState(false);
  const [addProjectHostId, setAddProjectHostId] = useState<string | null>(null);
  const [addProjectFromNewSession, setAddProjectFromNewSession] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsModalTab>('hosts');
  const settingsRequestCloseRef = useRef<(() => void) | null>(null);
  const closeSettingsModal = useCallback(() => setSettingsOpen(false), []);
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpMode, setJumpMode] = useState<JumpPaletteMode>('all');
  const jumpFromSidebarRef = useRef(false);
  const [shortcutsHelpOpen, setShortcutsHelpOpen] = useState(false);
  const [workspaceCommandReq, setWorkspaceCommandReq] = useState<WorkspaceCommandRequest | null>(
    null,
  );
  const [secondaryView, setSecondaryView] = useState<SecondaryModalView>(null);
  const [automationsInitialTab, setAutomationsInitialTab] = useState<
    'schedules' | 'subscriptions' | 'usage' | 'evolution' | 'self_optimize'
  >('schedules');
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackInitialTab, setFeedbackInitialTab] = useState<'submit' | 'history'>('submit');
  const [feedbackHighlightId, setFeedbackHighlightId] = useState<string | null>(null);
  const [feedbacks, setFeedbacks] = useState<FeedbackReportItem[]>([]);
  const [feedbackServerSummary, setFeedbackServerSummary] =
    useState<FeedbackSummaryCounts | null>(null);
  const [feedbackLoading, setFeedbackLoading] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [lastSeenFeedbackAt, setLastSeenFeedbackAt] = useState<string>(() => {
    try {
      return localStorage.getItem('cc_feedback_last_seen_v1') || '';
    } catch {
      return '';
    }
  });
  const feedbackOpenRef = useRef(false);
  feedbackOpenRef.current = feedbackOpen;
  const [recentUiError, setRecentUiError] = useState<string | null>(null);
  const [viewportSnapshot, setViewportSnapshot] = useState<{ w: number | null; h: number | null }>(
    () => ({
      w: typeof window !== 'undefined' ? window.innerWidth : null,
      h: typeof window !== 'undefined' ? window.innerHeight : null,
    }),
  );
  const [planTask, setPlanTask] = useState<TaskItem | null>(null);
  const openPlanTaskIdRef = useRef<string | null>(null);
  const [queuedPlanRefresh, setQueuedPlanRefresh] = useState<{ taskId: string } | null>(null);
  const [checkedPlanRefresh, setCheckedPlanRefresh] = useState<{ taskId: string } | null>(null);
  const [planRefreshCount, setPlanRefreshCount] = useState(0);
  const [planNotifyPending, setPlanNotifyPending] = useState(false);
  const [secondaryDirty, setSecondaryDirty] = useState(false);
  const [pendingSecondaryView, setPendingSecondaryView] = useState<{ target: SecondaryModalView } | null>(null);
  const [secondaryBusy, setSecondaryBusy] = useState(false);
  const secondaryGuardRef = useRef({ dirty: false, busy: false });
  const [automationsHasUnsavedDraft, setAutomationsHasUnsavedDraft] = useState(false);
  const [pendingAutomationsLeaveTarget, setPendingAutomationsLeaveTarget] = useState<
    SecondaryModalView | '__close__' | null
  >(null);
  const [workflowsHasUnsavedDraft, setWorkflowsHasUnsavedDraft] = useState(false);
  const [pendingWorkflowsLeaveTarget, setPendingWorkflowsLeaveTarget] = useState<
    SecondaryModalView | '__close__' | null
  >(null);
  const secondaryBackdropRef = useRef<HTMLDivElement | null>(null);
  const secondaryTabsRef = useRef<HTMLDivElement | null>(null);
  const secondaryCardRef = useRef<HTMLDivElement | null>(null);
  const takeoverBackdropRef = useRef<HTMLDivElement | null>(null);
  const takeoverCardRef = useRef<HTMLDivElement | null>(null);
  const [syncing, setSyncing] = useState(false);

  useVisualViewport();
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeqRef = useRef(1);
  const lastToastRef = useRef<{ message: string; at: number } | null>(null);

  const [takeoverConflict, setTakeoverConflict] = useState<{
    ext: ExternalSessionItem;
    reason: string;
    onConfirmed?: () => void;
    opts?: {
      initialPrompt?: string;
      resumeInterrupted?: boolean;
      targetHarness?: HarnessKind;
      targetChannelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
    };
  } | null>(null);
  const [takeoverBusy, setTakeoverBusy] = useState(false);

  // Single global WsSupervisor state (never torn down on thread selection!)
  const [wsSnapshot, setWsSnapshot] = useState<WsPhaseSnapshot>({
    connected: false,
    phase: 'connecting',
    rttMs: null,
    attempt: 0,
    degraded: false,
  });
  const wsRef = useRef<WsSupervisor | null>(null);
  const [wsClient, setWsClient] = useState<WsSupervisor | null>(null);
  const hasAutoSelectedRef = useRef(false);

  const selectedTaskId = selection.kind === 'task' ? selection.id : null;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const selectedTaskIdRef = useRef<string | null>(null);
  selectedTaskIdRef.current = selectedTaskId;
  const taskDetailCacheRef = useRef(new Map<string, TimelineDetail>());
  const restoredSelectionRef = useRef<WorkbenchSelection | null>(null);
  const lifecycleVersionRef = useRef(0);
  const lifecycleChangesRef = useRef(new Map<string, LifecycleSnapshot>());
  const lifecycleOperationsRef = useRef(new Map<string, LifecycleOperation>());
  const lastLifecycleWriteRef = useRef(new Map<string, symbol>());
  const [lifecycleOperations, setLifecycleOperations] = useState<ReadonlyMap<string, LifecycleOperation>>(new Map());
  const batchLifecycleRef = useRef(false);
  const [batchLifecycle, setBatchLifecycle] = useState(false);
  const externalRefreshSeqRef = useRef(0);
  const appliedExternalRefreshSeqRef = useRef(0);
  const queueSyncByTaskRef = useRef<Map<string, QueueSyncRecord>>(new Map());
  const checkpointEpochByTaskRef = useRef<Map<string, number>>(new Map());
  const bufferedEventsRef = useRef(new Map<string, TaskEventItem[]>());
  const approvalOverridesRef = useRef(new Map<string, ApprovalOverride>());
  const knownSupervisorSessionIdsRef = useRef<Set<string>>(new Set());
  const inFlightDetailRef = useRef(new Map<string, { promise: Promise<string | null>; pending: boolean }>());
  const gapRecoveryRef = useRef<{ taskId: string; attempts: number } | null>(null);
  const trailingDetailTimerRef = useRef<number | null>(null);
  const trailingDetailTargetRef = useRef<{ taskId: string; fireAt: number; gapOnly: boolean } | null>(null);
  const workspaceRefreshTimerRef = useRef<number | null>(null);
  const externalRefreshTimerRef = useRef<number | null>(null);

  const cacheTaskDetail = useCallback((next: TimelineDetail) => {
    const cache = taskDetailCacheRef.current;
    cache.delete(next.task.id);
    cache.set(next.task.id, next);
    const maxCached = isMobileTouchViewport() ? 3 : 16;
    while (cache.size > maxCached) {
      const oldestKey = cache.keys().next().value;
      if (!oldestKey) break;
      cache.delete(oldestKey);
    }
  }, []);

  const recordLifecyclePatch = useCallback((key: string, fields: LifecycleFields) => {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const previous = lifecycleChangesRef.current.get(key);
    const version = ++lifecycleVersionRef.current;
    lifecycleChangesRef.current.set(key, {
      fields: { ...previous?.fields, ...fields },
      versions: { ...previous?.versions, ...Object.fromEntries(keys.map((name) => [name, version])) },
    });
  }, []);

  const patchApprovalLocally = useCallback(
    (
      approvalId: string,
      patch: ApprovalPatch,
      taskId?: string | null,
    ) => {
      const applyToDetail = (detail: TimelineDetail | undefined, detailTaskId: string) => {
        if (!detail || (taskId && detailTaskId !== taskId)) return detail;
        if (!detail.approvals?.some((a) => a.id === approvalId)) return detail;
        return {
          ...detail,
          approvals: detail.approvals.map((a) => (a.id === approvalId ? { ...a, ...patch } : a)),
        };
      };
      setApprovals((prev) => prev.map((a) => (a.id === approvalId ? { ...a, ...patch } : a)));
      const cache = taskDetailCacheRef.current;
      for (const [tid, detail] of Array.from(cache.entries())) {
        if (taskId && tid !== taskId) continue;
        const next = applyToDetail(detail, tid);
        if (next && next !== detail) cacheTaskDetail(next);
      }
      setTaskDetail((prev) => {
        if (!prev) return prev;
        return applyToDetail(prev, prev.task.id) ?? prev;
      });
    },
    [cacheTaskDetail],
  );

  const recordApprovalOverride = useCallback((
    id: string, patch: ApprovalPatch, taskId?: string | null, gone = false,
  ) => {
    const existing = approvalOverridesRef.current.get(id);
    const record = {
      patch: { ...existing?.patch, ...patch },
      taskId: taskId ?? existing?.taskId,
      awaitingList: true,
      awaitingDetail: true,
      gone,
    };
    approvalOverridesRef.current.set(id, record);
    patchApprovalLocally(id, record.patch, record.taskId);
  }, [patchApprovalLocally]);

  const applyApprovalOverrides = useCallback((items: ApprovalItem[], detailTaskId?: string) => {
    const overrides = approvalOverridesRef.current;
    if (overrides.size === 0) return items;
    const byId = new Map(items.map((item) => [item.id, item]));
    for (const [id, override] of overrides) {
      const item = byId.get(id);
      if (detailTaskId && detailTaskId !== (override.taskId ?? item?.taskId)) continue;
      const converged = item ? item.status !== 'pending' : Boolean(override.gone);
      if (detailTaskId) override.awaitingDetail = !converged;
      else override.awaitingList = !converged;
      if (item && converged) {
        override.taskId ??= item.taskId;
        override.patch = {
          ...override.patch, status: item.status, decisionNote: item.decisionNote, resolvedAt: item.resolvedAt,
        };
      }
      if (!override.awaitingList && !override.awaitingDetail) {
        overrides.delete(id);
        if (override.patch.readbackPending) {
          patchApprovalLocally(id, { ...override.patch, readbackPending: false }, override.taskId);
        }
      }
    }
    return items.map((item) => {
      const override = overrides.get(item.id);
      if (!override) return item;
      return item.status === 'pending'
        ? { ...item, ...override.patch }
        : { ...item, readbackPending: override.patch.readbackPending };
    });
  }, [patchApprovalLocally]);

  const applyTaskUpdate = useCallback((id: string, patch: Partial<TaskItem>) => {
    if (Object.keys(patch).length === 0) return;
    const update = (task: TaskItem) => ({ ...task, ...patch });
    setTasks((prev) => prev.map((task) => (task.id === id ? update(task) : task)));
    setTaskDetail((prev) => prev?.task.id === id ? { ...prev, task: update(prev.task) } : prev);
    const cached = taskDetailCacheRef.current.get(id);
    if (cached) cacheTaskDetail({ ...cached, task: update(cached.task) });

    const fields: LifecycleFields = {};
    if (patch.lifecycleState !== undefined) fields.lifecycleState = patch.lifecycleState;
    if (patch.pinnedAt !== undefined) fields.pinnedAt = patch.pinnedAt;
    if (patch.pinOrder !== undefined) fields.pinOrder = patch.pinOrder;
    if (patch.isResident !== undefined) fields.isResident = patch.isResident;
    if (patch.residentKind !== undefined) fields.residentKind = patch.residentKind;
    if (patch.updatedAt !== undefined) fields.updatedAt = patch.updatedAt;
    recordLifecyclePatch(`task:${id}`, fields);
  }, [cacheTaskDetail, recordLifecyclePatch]);

  // A list or detail fetch started before a lifecycle change can finish after its receipt.
  const reconcileLifecycle = useCallback(<T extends TaskItem | ExternalSessionItem,>(
    item: T, key: string, atStart: number,
  ): T => {
    const latest = lifecycleChangesRef.current.get(key);
    const pending = lifecycleOperationsRef.current.get(key);
    if (!latest && !pending) return item;
    const changed = latest && Object.fromEntries(
      (Object.keys(latest.versions) as LifecycleField[])
        .filter((field) => (latest.versions[field] ?? 0) > atStart)
        .map((field) => [field, latest.fields[field]]),
    );
    return {
      ...item,
      ...changed,
      ...pending?.optimistic,
    };
  }, []);

  const setQueueSyncRecord = useCallback((taskId: string, record: QueueSyncRecord) => {
    const map = queueSyncByTaskRef.current;
    map.delete(taskId);
    map.set(taskId, record);
    if (map.size > 64) {
      const oldestKey = map.keys().next().value;
      if (oldestKey) map.delete(oldestKey);
    }
  }, []);

  const applyAuthoritativeQueueForTask = useCallback(
    (taskId: string, items: ThreadQueueItem[], incomingRevision: number | null): boolean => {
      const { accepted, record } = reconcileQueueMutationSnapshot(
        queueSyncByTaskRef.current.get(taskId),
        items,
        incomingRevision,
      );
      if (!accepted) return false;
      setQueueSyncRecord(taskId, record);
      const nextItems = record.items ?? items;
      const nextRev = record.revision;
      const cached = taskDetailCacheRef.current.get(taskId);
      if (cached) {
        const cachedItems = Array.isArray(cached.queueItems) ? cached.queueItems : [];
        const cachedRev = readQueueRevision(cached);
        if (!areQueueItemsEqual(cachedItems, nextItems) || cachedRev !== nextRev) {
          cacheTaskDetail(attachQueueRevision({ ...cached, queueItems: nextItems }, nextRev));
        }
      }
      setTaskDetail((prev) => {
        if (!prev || prev.task.id !== taskId) return prev;
        const prevItems = Array.isArray(prev.queueItems) ? prev.queueItems : [];
        const prevRev = readQueueRevision(prev);
        if (areQueueItemsEqual(prevItems, nextItems) && prevRev === nextRev) {
          return prev;
        }
        return attachQueueRevision({ ...prev, queueItems: nextItems }, nextRev);
      });
      return true;
    },
    [cacheTaskDetail, setQueueSyncRecord],
  );

  const updateSelection = useCallback((next: WorkbenchSelection) => {
    const prevTaskId = selectedTaskIdRef.current;
    selectionRef.current = next;
    const nextTaskId = next.kind === 'task' ? next.id : null;
    selectedTaskIdRef.current = nextTaskId;
    const isMobile = isMobileTouchViewport();
    if (prevTaskId && prevTaskId !== nextTaskId && isMobile) {
      bufferedEventsRef.current.delete(prevTaskId);
    }
    const commitSelection = () => {
      setDetailError(null);
      if (next.kind === 'task') {
        const cached = taskDetailCacheRef.current.get(next.id) ?? null;
        setTaskDetail(cached);
        setDetailLoading(!cached);
      } else {
        setTaskDetail(null);
        setDetailLoading(false);
      }
      setSelection(next);
    };
    if (isMobile) {
      startTransition(commitSelection);
    } else {
      commitSelection();
    }
  }, []);

  const offlineHostIds = useMemo(
    () => new Set(hosts.filter((h) => !h.online).map((h) => h.id)),
    [hosts],
  );
  const hostOnlineByIdRef = useRef<Map<string, boolean>>(new Map());
  useEffect(() => {
    const next = new Map<string, boolean>();
    for (const h of hosts) {
      next.set(h.id, h.online);
    }
    hostOnlineByIdRef.current = next;
  }, [hosts]);

  const [hostNotifications, setHostNotifications] = useState<HostNotificationItem[]>([]);
  const hostNotificationsRef = useRef<HostNotificationItem[]>([]);
  const notifyHostOnlineByIdRef = useRef<Map<string, boolean>>(new Map());
  const dismissedOfflineHostIdsRef = useRef<Set<string>>(new Set());
  const hostRecoveryTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (!user) {
      for (const timerId of hostRecoveryTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      hostRecoveryTimersRef.current.clear();
      notifyHostOnlineByIdRef.current = new Map();
      dismissedOfflineHostIdsRef.current = new Set();
      hostNotificationsRef.current = [];
      setHostNotifications([]);
      return;
    }
    if (hosts.length === 0) return;

    const nowIso = new Date().toISOString();
    const res = reconcileHostNotifications(
      hostNotificationsRef.current,
      hosts,
      notifyHostOnlineByIdRef.current,
      dismissedOfflineHostIdsRef.current,
      nowIso,
    );
    notifyHostOnlineByIdRef.current = res.nextOnlineById;
    dismissedOfflineHostIdsRef.current = res.nextDismissedOfflineIds;
    hostNotificationsRef.current = res.notifications;
    setHostNotifications(res.notifications);

    for (const recId of res.recoveredIds) {
      const existing = hostRecoveryTimersRef.current.get(recId);
      if (existing !== undefined) {
        window.clearTimeout(existing);
      }
      const timerId = window.setTimeout(() => {
        hostRecoveryTimersRef.current.delete(recId);
        const nextList = hostNotificationsRef.current.filter((item) => item.id !== recId);
        hostNotificationsRef.current = nextList;
        setHostNotifications(nextList);
      }, 4500);
      hostRecoveryTimersRef.current.set(recId, timerId);
    }
  }, [hosts, user]);

  useEffect(
    () => () => {
      for (const timerId of hostRecoveryTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      hostRecoveryTimersRef.current.clear();
    },
    [],
  );

  const handleDismissHostNotification = useCallback((item: HostNotificationItem) => {
    if (item.kind === 'offline') {
      dismissedOfflineHostIdsRef.current.add(item.hostId);
    }
    const timerId = hostRecoveryTimersRef.current.get(item.id);
    if (timerId !== undefined) {
      window.clearTimeout(timerId);
      hostRecoveryTimersRef.current.delete(item.id);
    }
    const nextList = hostNotificationsRef.current.filter((n) => n.id !== item.id);
    hostNotificationsRef.current = nextList;
    setHostNotifications(nextList);
  }, []);

  const activeSelectedTask = useMemo<TaskItem | null>(() => {
    if (selection.kind !== 'task') return null;
    if (taskDetail?.task?.id === selection.id) return taskDetail.task;
    return tasks.find((t) => t.id === selection.id) ?? null;
  }, [selection, taskDetail?.task, tasks]);

  const { sessionTpsByTaskId, activeSessionTps } = useLiveModelTps({
    ws: wsClient,
    tasks,
    activeTask: activeSelectedTask,
    detail: taskDetail,
  });

  const unifiedSessions = useMemo(
    () =>
      buildUnifiedSessions(tasks, externalSessions, projects, {
        pinnedKeys: localPinnedKeys,
        settledKeys: localSettledKeys,
        visitedAtByKey,
        snoozedUntilByKey,
        customTitlesByKey,
        offlineHostIds,
      }),
    [
      tasks,
      externalSessions,
      projects,
      localPinnedKeys,
      localSettledKeys,
      visitedAtByKey,
      snoozedUntilByKey,
      customTitlesByKey,
      offlineHostIds,
    ],
  );
  const unifiedSessionsRef = useRef(unifiedSessions);
  unifiedSessionsRef.current = unifiedSessions;

  // Dynamic browser tab title with attention/running badge (T3 Code ThreadActivityAnnouncer pattern)
  useEffect(() => {
    if (!user) {
      document.title = 'CC-AGENT';
      return;
    }
    const pendingCount = approvals.filter((a) => a.status === 'pending').length;
    const needsYouSessions = unifiedSessions.filter(
      (s) => s.status === 'waiting_approval' || s.status === 'plan_review',
    ).length;
    const attentionCount = Math.max(pendingCount, needsYouSessions);
    const runningCount = unifiedSessions.filter(
      (s) => s.status === 'running' || Boolean(s.activeWriting),
    ).length;
    const currentKey =
      selection.kind === 'task'
        ? `task:${selection.id}`
        : selection.kind === 'external'
          ? `ext:${selection.id}`
          : null;
    const activeTitle =
      (currentKey ? unifiedSessions.find((s) => s.key === currentKey)?.title : null) || '工作台';
    const shortTitle = activeTitle.length > 36 ? `${activeTitle.slice(0, 36)}…` : activeTitle;

    if (attentionCount > 0) {
      document.title = `[? 待处理 ${attentionCount}] ${shortTitle} — CC-AGENT`;
    } else if (runningCount > 0) {
      document.title = `[运行中] ${shortTitle} — CC-AGENT`;
    } else {
      document.title = `${shortTitle} — CC-AGENT`;
    }
  }, [user, approvals, unifiedSessions, selection]);

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const showToast = useCallback(
    (
      message: string,
      undoOrOpts?: (() => void) | ShowToastOptions,
      actionLabel?: string,
    ) => {
      const opts: ShowToastOptions =
        typeof undoOrOpts === 'function'
          ? { undo: undoOrOpts, actionLabel }
          : (undoOrOpts ?? {});
      const now = Date.now();
      if (
        !opts.undo &&
        lastToastRef.current &&
        lastToastRef.current.message === message &&
        now - lastToastRef.current.at < 1500
      ) {
        return;
      }
      lastToastRef.current = { message, at: now };
      const tone = inferToastTone(message, opts.tone);
      const id = toastSeqRef.current++;
      const item: ToastItem = {
        id,
        message,
        tone,
        undo: opts.undo,
        actionLabel: opts.actionLabel ?? actionLabel,
        durationMs: opts.durationMs ?? defaultToastDuration(tone),
        sticky: opts.sticky,
      };
      setToasts((prev) => [...prev.slice(-4), item]);
    },
    [],
  );

  // Global 401 session-expiry notification
  useEffect(() => {
    return subscribeAuthExpired(() => {
      setAuthExpiredNotice(true);
    });
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
    document.documentElement.setAttribute('data-theme-preset', themePreset);
    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    if (metaThemeColor) {
      metaThemeColor.setAttribute('content', getThemeColorMeta(theme, themePreset));
    }
    try {
      localStorage.setItem('cc_theme', theme);
      localStorage.setItem(THEME_PRESET_STORAGE_KEY, themePreset);
    } catch {
      // ignore
    }
  }, [theme, themePreset]);

  // Preserve the desktop rail preference across mobile drawer transitions, including rotation.
  useEffect(() => {
    let drawer = checkMobileDrawerMode();
    const onChange = () => {
      const next = checkMobileDrawerMode();
      if (drawer === next) return;
      drawer = next;
      setSidebarCollapsed(drawer || desktopSidebarCollapsedRef.current);
    };
    window.addEventListener('resize', onChange);
    return () => window.removeEventListener('resize', onChange);
  }, []);

  // F6 / Shift+F6 four-region workspace focus ring (sidebar -> timeline -> composer -> inspector)
  useWorkspaceFocusCycle(Boolean(user));

  const inheritedProjectId = useMemo(
    () =>
      resolveInheritedNewThreadProjectId({
        selection,
        tasks,
        externalSessions,
        projects,
      }),
    [selection, tasks, externalSessions, projects],
  );

  // Global shortcuts: ⌘J/K (Jump), ⌘P (Files), ⌘⇧P (Commands), ⌘⇧O / ⌥N (New Thread in Context),
  // ⌘/ or ? (Shortcuts Help), ⌥⌘↑/↓ (Cycle Active Threads), ⌘, (Settings), ⌘Z (5s Undo), Esc
  const stepActiveThreadRef = useRef<(dir: -1 | 1) => void>(() => {});
  const startNewInContextRef = useRef<() => void>(() => {});

  const onSecondaryDraftChange = useCallback((dirty: boolean) => {
    secondaryGuardRef.current.dirty = dirty;
    setSecondaryDirty(dirty);
  }, []);
  const onSecondaryBusyChange = useCallback((busy: boolean) => {
    secondaryGuardRef.current.busy = busy;
    setSecondaryBusy(busy);
  }, []);

  const commitSecondaryView = useCallback((next: SecondaryModalView) => {
    if (secondaryGuardRef.current.busy) return;
    secondaryGuardRef.current.dirty = false;
    setSecondaryDirty(false);
    setQueuedPlanRefresh(null);
    setCheckedPlanRefresh(null);
    setPlanNotifyPending(false);
    setPendingSecondaryView(null);
    if (next !== 'automations') {
      setAutomationsHasUnsavedDraft(false);
      setPendingAutomationsLeaveTarget(null);
    }
    if (next !== 'workflows') {
      setWorkflowsHasUnsavedDraft(false);
      setPendingWorkflowsLeaveTarget(null);
    }
    // Keep the editor bound to its opening task across workspace/detail refreshes.
    const task = next === 'plan' ? activeSelectedTask : null;
    openPlanTaskIdRef.current = task?.id ?? null;
    setPlanTask(task);
    setSecondaryView(next);
  }, [activeSelectedTask]);

  const requestSecondaryView = useCallback((next: SecondaryModalView) => {
    if (
      secondaryGuardRef.current.busy ||
      pendingSecondaryView ||
      pendingAutomationsLeaveTarget ||
      pendingWorkflowsLeaveTarget ||
      next === secondaryView
    ) {
      return false;
    }
    if (secondaryGuardRef.current.dirty) {
      setPendingSecondaryView({ target: next });
      return false;
    }
    if (secondaryView === 'automations' && next !== 'automations' && automationsHasUnsavedDraft) {
      setPendingAutomationsLeaveTarget(next ?? '__close__');
      return false;
    }
    if (secondaryView === 'workflows' && next !== 'workflows' && workflowsHasUnsavedDraft) {
      setPendingWorkflowsLeaveTarget(next ?? '__close__');
      return false;
    }
    commitSecondaryView(next);
    return true;
  }, [
    secondaryView,
    pendingSecondaryView,
    pendingAutomationsLeaveTarget,
    pendingWorkflowsLeaveTarget,
    automationsHasUnsavedDraft,
    workflowsHasUnsavedDraft,
    commitSecondaryView,
  ]);

  const requestCloseSecondaryView = useCallback(() => requestSecondaryView(null), [requestSecondaryView]);

  useEffect(() => {
    if (secondaryView !== 'automations') {
      setAutomationsHasUnsavedDraft(false);
      setPendingAutomationsLeaveTarget(null);
    }
    if (secondaryView !== 'workflows') {
      setWorkflowsHasUnsavedDraft(false);
      setPendingWorkflowsLeaveTarget(null);
    }
    if (secondaryView) {
      const scrollBody = secondaryCardRef.current?.querySelector<HTMLElement>('.v3-secondary-modal-body');
      if (scrollBody) scrollBody.scrollTop = 0;
    }
  }, [secondaryView]);

  useEffect(() => {
    if (secondaryView !== 'plan' || !queuedPlanRefresh || queuedPlanRefresh.taskId !== openPlanTaskIdRef.current
      || secondaryGuardRef.current.busy || pendingSecondaryView || planNotifyPending) return;
    if (secondaryGuardRef.current.dirty) {
      // Fetch the new version without replacing the editor's current draft or its write precondition.
      let current = true;
      void tasksApi.getPlan(queuedPlanRefresh.taskId).then(() => {
        if (current) setCheckedPlanRefresh(queuedPlanRefresh);
      }).catch(() => {});
      return () => { current = false; };
    }
    setQueuedPlanRefresh(null);
    setCheckedPlanRefresh(null);
    setPlanRefreshCount((count) => count + 1);
  }, [secondaryView, queuedPlanRefresh, secondaryDirty, secondaryBusy, pendingSecondaryView, planNotifyPending]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      const inEditable = Boolean(
        activeEl?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .xterm'),
      );
      const hasDialog = Boolean(document.querySelector('[role="dialog"]'));

      const hasSecurityDialog = Boolean(
        document.querySelector('.v3-approval-sheet-backdrop, .v3-confirm-modal-backdrop, .v3-takeover-backdrop'),
      );

      if (mod && !e.shiftKey && !e.altKey && (key === 'j' || key === 'k')) {
        // Note: Ctrl+J (without Cmd on macOS) is reserved for T3 Code terminal toggle when not Mac Cmd+J
        if (key === 'j' && e.ctrlKey && !e.metaKey) return;
        if (hasSecurityDialog) return;
        e.preventDefault();
        jumpFromSidebarRef.current = false;
        setJumpMode('all');
        setJumpOpen((v) => !v);
      } else if (mod && e.shiftKey && !e.altKey && key === 'p') {
        if (hasSecurityDialog) return;
        e.preventDefault();
        jumpFromSidebarRef.current = false;
        setJumpMode('commands');
        setJumpOpen(true);
      } else if (mod && !e.shiftKey && !e.altKey && key === 'p') {
        if (hasSecurityDialog) return;
        e.preventDefault();
        jumpFromSidebarRef.current = false;
        setJumpMode('files');
        setJumpOpen(true);
      } else if (
        (mod && e.shiftKey && !e.altKey && key === 'o') ||
        (e.altKey && !mod && !e.shiftKey && key === 'n' && !inEditable && !hasDialog)
      ) {
        if (!hasDialog) {
          e.preventDefault();
          startNewInContextRef.current();
        }
      } else if (mod && e.altKey && !e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        if (!hasDialog && !activeEl?.closest('.xterm')) {
          e.preventDefault();
          stepActiveThreadRef.current(e.key === 'ArrowUp' ? -1 : 1);
        }
      } else if (
        (mod && !e.shiftKey && !e.altKey && e.key === '/') ||
        (!mod && !e.altKey && e.key === '?' && !inEditable && !hasDialog)
      ) {
        if (hasSecurityDialog) return;
        e.preventDefault();
        setShortcutsHelpOpen((v) => !v);
      } else if (mod && e.key === ',') {
        if (hasSecurityDialog) return;
        e.preventDefault();
        if (settingsOpen) {
          // Route through SettingsModal's dirty-state guard so unsaved drafts are never dropped.
          settingsRequestCloseRef.current?.();
        } else {
          setSettingsOpen(true);
        }
      } else if (
        mod &&
        key === 'z' &&
        !inEditable
      ) {
        const latestUndo = [...toasts].reverse().find((t) => t.undo && !t.actionLabel);
        if (latestUndo?.undo) {
          e.preventDefault();
          const fn = latestUndo.undo;
          dismissToast(latestUndo.id);
          fn();
        }
      } else if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && e.keyCode !== 229) {
        // Never dismiss underlying modals when an inline two-step confirm, child popover, or higher-priority overlay is active
        if (
          hasActiveConfirmArm() ||
          document.querySelector(
            `${CHILD_DISMISSIBLE_POPOVER_SELECTOR}, [data-escape-trap="true"], .v3-confirm-modal-backdrop, .v3-approval-sheet-backdrop, .v3-takeover-backdrop, .cc-ap-backdrop, .v3-pr-modal-card, .v3-new-task-card, .v3-terminal-shell.is-fullscreen, .v3-switch-preflight-backdrop, .v3-text-modal-backdrop, .cc-lightbox-backdrop, .v4-quota-info-sheet-backdrop, .cc-feedback-backdrop`,
          )
        ) {
          return;
        }
        // LIFO: close only the topmost open top-level modal (SettingsModal owns its own dirty-guarded Escape)
        if (shortcutsHelpOpen) {
          setShortcutsHelpOpen(false);
        } else if (jumpOpen) {
          setJumpOpen(false);
        } else if (secondaryView) {
          requestCloseSecondaryView();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [toasts, dismissToast, shortcutsHelpOpen, jumpOpen, secondaryView, settingsOpen, requestCloseSecondaryView]);

  const workspaceRefreshSeqRef = useRef(0);
  const appliedWorkspaceRefreshSeqRef = useRef(0);

  const readWorkspace = useCallback(async (): Promise<string | null> => {
    const workspaceRefreshSeq = ++workspaceRefreshSeqRef.current;
    const externalRefreshSeq = ++externalRefreshSeqRef.current;
    const lifecycleAtStart = lifecycleVersionRef.current;
    try {
      const [hRes, pRes, tRes, aRes, extRes, mRes, qRes, chRes] = await Promise.all([
        hostsApi.list(),
        projectsApi.list(),
        tasksApi.list(),
        approvalsApi.list(),
        externalApi.list(),
        modelsApi.list().catch(() => null),
        quotasApi.get().catch(() => null),
        modelChannelsApi.list().catch(() => null),
      ]);
      if (workspaceRefreshSeq < appliedWorkspaceRefreshSeqRef.current) return null;
      appliedWorkspaceRefreshSeqRef.current = workspaceRefreshSeq;
      setWorkspaceInit('ready');
      setAuthExpiredNotice(false);
      const mergedTasks = tRes.items.map((t) => reconcileLifecycle(t, `task:${t.id}`, lifecycleAtStart));
      const mergedExts = extRes.items.map((ext) => reconcileLifecycle(ext, `ext:${ext.id}`, lifecycleAtStart));
      setHosts(hRes.items);
      setProjects(pRes.items);
      setTasks(mergedTasks);
      setApprovals(applyApprovalOverrides(aRes.items));
      if (externalRefreshSeq >= appliedExternalRefreshSeqRef.current) {
        appliedExternalRefreshSeqRef.current = externalRefreshSeq;
        setExternalSessions(mergedExts);
      }
      if (mRes) setModelCatalogs(mRes.items);
      if (qRes) setQuotas(qRes.items);
      if (chRes) setModelChannels(chRes.items);
      setSelectedHostId((prev) => {
        if (prev && hRes.items.some((h) => h.id === prev && !h.revokedAt)) return prev;
        return hRes.items.find((h) => h.online && !h.revokedAt)?.id ?? hRes.items[0]?.id ?? null;
      });

      if (!hasAutoSelectedRef.current) {
        if (mergedTasks.length > 0) {
          hasAutoSelectedRef.current = true;
          const active = mergedTasks.find((t) => t.lifecycleState !== 'settled') ?? mergedTasks[0];
          updateSelection({ kind: 'task', id: active.id });
        } else if (mergedExts.length > 0) {
          hasAutoSelectedRef.current = true;
          const activeExt =
            mergedExts.find((e) => e.lifecycleState !== 'settled') ?? mergedExts[0];
          updateSelection({ kind: 'external', id: activeExt.id });
        } else if (pRes.items.length > 0) {
          setSelection((prev) =>
            prev.kind === 'new' && !prev.projectId
              ? { kind: 'new', projectId: pRes.items[0].id }
              : prev,
          );
        }
      }
      return null;
    } catch (err) {
      // Never tear down healthy WS on transient HTTP error, but surface initial load failure clearly
      if (workspaceRefreshSeq < appliedWorkspaceRefreshSeqRef.current) return null;
      const error = formatUiError(err, '工作区初始化数据加载失败，请检查网络后重试');
      setWorkspaceInit((prev) => prev === 'ready' ? prev : { error });
      return error;
    }
  }, [applyApprovalOverrides, reconcileLifecycle, updateSelection]);

  const refreshWorkspace = useCallback(async () => { await readWorkspace(); }, [readWorkspace]);

  const scheduleWorkspaceRefresh = useCallback((delayMs = 400) => {
    if (workspaceRefreshTimerRef.current !== null) return;
    workspaceRefreshTimerRef.current = window.setTimeout(() => {
      workspaceRefreshTimerRef.current = null;
      void refreshWorkspaceRef.current();
    }, delayMs);
  }, []);

  const scheduleExternalSessionsRefresh = useCallback((delayMs = 350) => {
    if (externalRefreshTimerRef.current !== null) return;
    externalRefreshTimerRef.current = window.setTimeout(() => {
      externalRefreshTimerRef.current = null;
      const seq = ++externalRefreshSeqRef.current;
      const lifecycleAtStart = lifecycleVersionRef.current;
      void externalApi
        .list()
        .then(({ items }) => {
          if (seq < appliedExternalRefreshSeqRef.current) return;
          appliedExternalRefreshSeqRef.current = seq;
          setExternalSessions(items.map((ext) =>
            reconcileLifecycle(ext, `ext:${ext.id}`, lifecycleAtStart),
          ));
        })
        .catch(() => {});
    }, delayMs);
  }, [reconcileLifecycle]);

  const scheduleDetailRefresh = useCallback((id: string, delayMs = 600, gapOnly = false) => {
    const nextFireAt = Date.now() + delayMs;
    const existing = trailingDetailTargetRef.current;
    if (trailingDetailTimerRef.current !== null) {
      if (existing && existing.taskId === id && existing.fireAt <= nextFireAt && (!existing.gapOnly || gapOnly)) return;
      window.clearTimeout(trailingDetailTimerRef.current);
    }
    trailingDetailTargetRef.current = { taskId: id, fireAt: nextFireAt, gapOnly };
    trailingDetailTimerRef.current = window.setTimeout(() => {
      trailingDetailTimerRef.current = null;
      trailingDetailTargetRef.current = null;
      if (selectedTaskIdRef.current !== id) return;
      if (gapOnly) {
        if (!hasLiveGap(taskDetailCacheRef.current.get(id)?.events ?? [])) return;
        const previous = gapRecoveryRef.current;
        const attempts = previous?.taskId === id ? previous.attempts : 0;
        if (attempts >= 2) return;
        if (inFlightDetailRef.current.has(id)) return; // The active read will recheck the gap.
        gapRecoveryRef.current = { taskId: id, attempts: attempts + 1 };
      }
      void refreshTaskDetailRef.current(id);
    }, delayMs);
  }, []);

  const readTaskDetail = useCallback(async (id: string | null, fresh = false): Promise<string | null> => {
    const scheduled = trailingDetailTargetRef.current;
    if (trailingDetailTimerRef.current !== null && scheduled?.taskId === id && !scheduled.gapOnly) {
      window.clearTimeout(trailingDetailTimerRef.current);
      trailingDetailTimerRef.current = null;
      trailingDetailTargetRef.current = null;
    }
    if (!id) {
      setTaskDetail(null);
      setDetailLoading(false);
      return null;
    }
    const inFlight = inFlightDetailRef.current.get(id);
    if (inFlight) {
      if (fresh) {
        await inFlight.promise;
        return readTaskDetail(id, true);
      }
      inFlight.pending = true;
      return inFlight.promise;
    }

    if (selectedTaskIdRef.current === id && !taskDetailCacheRef.current.has(id)) {
      setDetailLoading(true);
    }

    const entry = {
      pending: false,
      promise: Promise.resolve<string | null>(null),
    };
    const reqQueueEpoch = queueSyncByTaskRef.current.get(id)?.epoch ?? 0;
    const reqCpEpoch = checkpointEpochByTaskRef.current.get(id) ?? 0;
    const lifecycleKey = `task:${id}`;
    const lifecycleAtStart = lifecycleVersionRef.current;
    entry.promise = (async () => {
      try {
        const rawDetail = isMobileTouchViewport()
          ? await tasksApi.detail(id, { mobile: true })
          : await tasksApi.detail(id);
        const d = {
          ...rawDetail,
          approvals: applyApprovalOverrides(rawDetail.approvals, id),
          task: reconcileLifecycle(rawDetail.task, lifecycleKey, lifecycleAtStart),
        };
        const existing = taskDetailCacheRef.current.get(id);
        const buffered = bufferedEventsRef.current.get(id) ?? [];
        const merged = mergeRefreshedTaskDetail(existing, d, buffered);
        const rawQueueItems = Array.isArray(d.queueItems) ? d.queueItems : [];
        const rawQueueRev = readQueueRevision(d);
        const queueRecon = reconcileQueueDetailSnapshot(
          queueSyncByTaskRef.current.get(id),
          reqQueueEpoch,
          rawQueueItems,
          rawQueueRev,
        );
        setQueueSyncRecord(id, queueRecon.record);
        const cpChangedDuringFetch =
          (checkpointEpochByTaskRef.current.get(id) ?? 0) !== reqCpEpoch;
        const reconciled = attachQueueRevision(
          {
            ...merged,
            queueItems: queueRecon.items,
            ...(cpChangedDuringFetch && existing?.task.id === id && Array.isArray(existing.checkpoints)
              ? { checkpoints: existing.checkpoints }
              : {}),
          },
          queueRecon.revision,
        );
        bufferedEventsRef.current.delete(id);
        cacheTaskDetail(reconciled);
        if (selectedTaskIdRef.current === id) {
          setTaskDetail(reconciled);
          setDetailError(null);
        }
        return null;
      } catch (err) {
        const msg = formatUiError(err, '加载会话详情失败，请稍后重试');
        if (selectedTaskIdRef.current === id) {
          if (!taskDetailCacheRef.current.has(id)) {
            setDetailError(msg);
          } else {
            showToast(`会话最新状态同步失败：${msg}`, { tone: 'warning' });
          }
        }
        return msg;
      } finally {
        if (selectedTaskIdRef.current === id) {
          setDetailLoading(false);
        }
        inFlightDetailRef.current.delete(id);
        if (entry.pending && selectedTaskIdRef.current === id) {
          scheduleDetailRefresh(id, 220);
        }
        if (selectedTaskIdRef.current === id) {
          if (hasLiveGap(taskDetailCacheRef.current.get(id)?.events ?? [])) {
            const recovery = gapRecoveryRef.current;
            if (recovery?.taskId !== id || recovery.attempts < 2) scheduleDetailRefresh(id, 1500, true);
          } else {
            gapRecoveryRef.current = null;
          }
        }
      }
    })();
    inFlightDetailRef.current.set(id, entry);
    return entry.promise;
  }, [applyApprovalOverrides, cacheTaskDetail, reconcileLifecycle, scheduleDetailRefresh, setQueueSyncRecord, showToast]);

  const refreshTaskDetail = useCallback(async (id: string | null) => { await readTaskDetail(id); }, [readTaskDetail]);

  const handlePrependTaskHistory = useCallback(
    (taskId: string, page: TaskHistoryPageResponse, meta?: { fillGapId?: string }) => {
      const cached = taskDetailCacheRef.current.get(taskId);
      if (cached) {
        const nextCached = applyTaskHistoryPage(cached, taskId, page, meta);
        if (nextCached) cacheTaskDetail(nextCached);
      }
      setTaskDetail((prev) => {
        if (!prev || prev.task.id !== taskId) return prev;
        const nextDetail = applyTaskHistoryPage(prev, taskId, page, meta);
        if (nextDetail) {
          cacheTaskDetail(nextDetail);
        }
        return nextDetail;
      });
    },
    [cacheTaskDetail],
  );

  const refreshWorkspaceRef = useRef(refreshWorkspace);
  refreshWorkspaceRef.current = refreshWorkspace;
  const refreshTaskDetailRef = useRef(refreshTaskDetail);
  refreshTaskDetailRef.current = refreshTaskDetail;

  useEffect(() => {
    authApi
      .status()
      .then((res) => {
        setBootstrapped(res.bootstrapped);
        setUser(res.user);
        if (res.user?.preferences?.theme) {
          setTheme(res.user.preferences.theme);
        }
        if (res.user?.preferences?.themePreset) {
          setThemePreset(normalizeThemePreset(res.user.preferences.themePreset));
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  // Single long-lived WsSupervisor scoped ONLY to authenticated user.id!
  const userId = user?.id ?? null;
  useEffect(() => {
    if (!userId) {
      wsRef.current?.disconnect();
      wsRef.current = null;
      setWsClient(null);
      return;
    }
    void refreshWorkspaceRef.current();
    const ws = new WsSupervisor();
    wsRef.current = ws;
    setWsClient(ws);
    let wasDisconnectedAfterConnect = false;
    let hasConnectedOnce = false;
    const unsubPhase = ws.onPhaseChange((snap) => {
      setWsSnapshot(snap);
      if (!snap.connected) {
        if (hasConnectedOnce) {
          wasDisconnectedAfterConnect = true;
        }
      } else if (snap.phase === 'connected') {
        if (hasConnectedOnce && wasDisconnectedAfterConnect) {
          wasDisconnectedAfterConnect = false;
          scheduleWorkspaceRefresh(250);
          if (openPlanTaskIdRef.current) setQueuedPlanRefresh({ taskId: openPlanTaskIdRef.current });
          if (selectedTaskIdRef.current) {
            scheduleDetailRefresh(selectedTaskIdRef.current, 250);
          }
        }
        hasConnectedOnce = true;
      }
    });
    const unsubFrame = ws.onFrame((frame) => {
      if (frame.type === 'host.status' && frame.payload) {
        const ev = frame.payload as HostStatusEvent;
        const prevOnline = hostOnlineByIdRef.current.get(ev.hostId);
        hostOnlineByIdRef.current.set(ev.hostId, ev.online);
        setHosts((prev) =>
          prev.some((h) => h.id === ev.hostId)
            ? prev.map((h) =>
                h.id === ev.hostId
                  ? {
                      ...h,
                      online: ev.online,
                      lastSeenAt: ev.lastSeenAt ?? h.lastSeenAt,
                      stoppedAt: ev.online ? null : ev.stoppedAt ? ev.stoppedAt : h.stoppedAt ?? null,
                      version: ev.version ?? h.version,
                      capabilities: ev.capabilities ?? h.capabilities,
                      metrics: ev.metrics ?? h.metrics,
                      clis: ev.clis ?? h.clis,
                    }
                  : h,
              )
            : prev,
        );
        if (!ev.online) {
          setExternalSessions((prev) =>
            prev.some((ext) => ext.hostId === ev.hostId && ext.activeWriting)
              ? prev.map((ext) =>
                  ext.hostId === ev.hostId && ext.activeWriting
                    ? { ...ext, activeWriting: false }
                    : ext,
                )
              : prev,
          );
        }
        if (prevOnline === undefined || prevOnline !== ev.online) {
          scheduleWorkspaceRefresh(prevOnline === undefined ? 250 : 400);
        }
      }
      if (frame.type === 'models.report' && frame.payload) {
        const rep = frame.payload as ModelsReportPayload;
        if (rep.hostId && Array.isArray(rep.catalogs)) {
          const nowIso = new Date().toISOString();
          setModelCatalogs((prev) => {
            const next = [...prev];
            for (const cat of rep.catalogs) {
              const item: StoredHarnessCatalogItem = {
                ...cat,
                hostId: rep.hostId!,
                updatedAt: nowIso,
              };
              const idx = next.findIndex(
                (x) => x.hostId === item.hostId && x.harness === item.harness,
              );
              if (idx >= 0) next[idx] = item;
              else next.push(item);
            }
            return next;
          });
        }
      }
      if (frame.type === 'worktree.setup.progress' && frame.payload) {
        const prog = frame.payload as WorktreeSetupProgressItem;
        if (prog.taskId) {
          setWorktreeProgressByTask((prev) => ({ ...prev, [prog.taskId]: prog }));
          if (prog.phase === 'ready' && !prog.requiresApproval) {
            window.setTimeout(() => {
              setWorktreeProgressByTask((prev) => {
                if (prev[prog.taskId]?.phase !== 'ready') return prev;
                const next = { ...prev };
                delete next[prog.taskId];
                return next;
              });
            }, 3000);
          }
        }
      }
      if (frame.type === 'quota.report') {
        void quotasApi
          .get()
          .then((qRes) => setQuotas(qRes.items))
          .catch(() => {});
      }
      if (frame.type === 'channels.updated') {
        void modelChannelsApi
          .list()
          .then((chRes) => setModelChannels(chRes.items))
          .catch(() => {});
      }
      if (frame.type === 'feedback.updated') {
        const p = (frame.payload ?? {}) as {
          feedback?: FeedbackReportItem;
          previousStatus?: string | null;
        };
        if (p.feedback && p.feedback.id) {
          const incoming = p.feedback;
          setFeedbacks((prev) => {
            const exists = prev.some((x) => x.id === incoming.id);
            return exists
              ? prev.map((x) => (x.id === incoming.id ? incoming : x))
              : [incoming, ...prev];
          });
          setFeedbackServerSummary(null);
          const statusChanged =
            p.previousStatus && p.previousStatus !== incoming.status;
          if (
            statusChanged &&
            !feedbackOpenRef.current &&
            (incoming.status === 'review_ready' ||
              incoming.status === 'completed' ||
              incoming.status === 'failed')
          ) {
            const toastMsg =
              incoming.status === 'review_ready'
                ? '您的反馈已完成自优化修复，待查看 Diff 并确认合入'
                : incoming.status === 'completed'
                  ? '您的反馈已通过 CC-AGENT 自优化完成修复'
                  : '您的反馈自优化执行遇阻，请查看原因或一键重试';
            showToast(toastMsg, {
              tone:
                incoming.status === 'completed'
                  ? 'success'
                  : incoming.status === 'failed'
                    ? 'error'
                    : 'info',
              actionLabel: '查看结果',
              undo: () => {
                setFeedbackHighlightId(incoming.id);
                setFeedbackInitialTab('history');
                setFeedbackOpen(true);
              },
            });
          }
        }
      }
      if (frame.type === 'task.updated') {
        const p = (frame.payload ?? {}) as {
          taskId?: string;
          source?: string;
          projectsDiscovered?: number;
          title?: string;
          description?: string;
          status?: TaskItem['status'];
          planStatus?: string;
          planUpdatedAt?: string;
          harness?: TaskItem['harness'];
          channelId?: string | null;
          model?: string;
          effort?: string;
          watchdogEnabled?: boolean;
          lifecycleState?: TaskItem['lifecycleState'];
          pinnedAt?: string | null;
          pinOrder?: number | null;
          isResident?: boolean;
          residentKind?: string | null;
          goal?: TaskItem['goal'];
          stagedSwitch?: TaskItem['stagedSwitch'];
          preparedHandoff?: TaskItem['preparedHandoff'];
          handoffContractId?: string | null;
          handoffStatus?: string | null;
          currentRound?: number | null;
          maxRounds?: number | null;
          reviewerTaskId?: string | null;
          verdict?: string | null;
          verdictSummary?: string | null;
          escalationReason?: string | null;
        };
        const hasGoalField = Object.prototype.hasOwnProperty.call(p, 'goal');
        const hasStagedSwitchField = Object.prototype.hasOwnProperty.call(p, 'stagedSwitch');
        const hasPreparedHandoffField = Object.prototype.hasOwnProperty.call(p, 'preparedHandoff');
        const hasChannelIdField = Object.prototype.hasOwnProperty.call(p, 'channelId');
        if (p.taskId) {
          if (p.taskId === openPlanTaskIdRef.current &&
            (p.planStatus || p.planUpdatedAt || p.status === 'plan_review')) {
            setQueuedPlanRefresh({ taskId: p.taskId });
          }
          applyTaskUpdate(p.taskId, {
            ...(typeof p.title === 'string' ? { title: p.title } : {}),
            ...(typeof p.description === 'string' ? { description: p.description } : {}),
            ...(typeof p.status === 'string' ? { status: p.status } : {}),
            ...(typeof p.harness === 'string' ? { harness: p.harness } : {}),
            ...(hasChannelIdField ? { channelId: p.channelId ?? null } : {}),
            ...(typeof p.model === 'string' ? { model: p.model } : {}),
            ...(typeof p.effort === 'string' ? { effort: p.effort } : {}),
            ...(typeof p.watchdogEnabled === 'boolean' ? { watchdogEnabled: p.watchdogEnabled } : {}),
            ...(p.lifecycleState === 'active' || p.lifecycleState === 'settled'
              ? { lifecycleState: p.lifecycleState }
              : {}),
            ...(p.pinnedAt === null || typeof p.pinnedAt === 'string' ? { pinnedAt: p.pinnedAt } : {}),
            ...(p.pinOrder === null || typeof p.pinOrder === 'number' ? { pinOrder: p.pinOrder } : {}),
            ...(typeof p.isResident === 'boolean' ? { isResident: p.isResident } : {}),
            ...(p.residentKind === null || typeof p.residentKind === 'string' ? { residentKind: p.residentKind } : {}),
            ...(hasGoalField ? { goal: p.goal ?? null } : {}),
            ...(hasStagedSwitchField ? { stagedSwitch: p.stagedSwitch ?? null } : {}),
            ...(hasPreparedHandoffField ? { preparedHandoff: p.preparedHandoff ?? null } : {}),
            ...(p.handoffContractId === null || typeof p.handoffContractId === 'string'
              ? { handoffContractId: p.handoffContractId }
              : {}),
            ...(p.handoffStatus === null || typeof p.handoffStatus === 'string'
              ? { handoffStatus: p.handoffStatus }
              : {}),
            ...(p.currentRound === null || typeof p.currentRound === 'number'
              ? { currentRound: p.currentRound }
              : {}),
            ...(p.maxRounds === null || typeof p.maxRounds === 'number'
              ? { maxRounds: p.maxRounds }
              : {}),
            ...(p.reviewerTaskId === null || typeof p.reviewerTaskId === 'string'
              ? { reviewerTaskId: p.reviewerTaskId }
              : {}),
            ...(p.verdict === null || typeof p.verdict === 'string' ? { verdict: p.verdict } : {}),
            ...(p.verdictSummary === null || typeof p.verdictSummary === 'string'
              ? { verdictSummary: p.verdictSummary }
              : {}),
            ...(p.escalationReason === null || typeof p.escalationReason === 'string'
              ? { escalationReason: p.escalationReason }
              : {}),
            ...lifecycleOperationsRef.current.get(`task:${p.taskId}`)?.optimistic,
          });
        }
        if (
          p.source === 'external_sessions_synced' &&
          !(typeof p.projectsDiscovered === 'number' && p.projectsDiscovered > 0)
        ) {
          scheduleExternalSessionsRefresh(350);
        } else {
          scheduleWorkspaceRefresh(350);
          if (selectedTaskIdRef.current && (!p.taskId || p.taskId === selectedTaskIdRef.current)) {
            void refreshTaskDetailRef.current(selectedTaskIdRef.current);
          }
        }
      }
      if (frame.type === 'approval.updated') {
        const p = (frame.payload ?? {}) as {
          approvalId?: string;
          taskId?: string;
          status?: string;
          decision?: string;
          note?: string | null;
          decisionNote?: string | null;
        };
        if (p.taskId && p.taskId === openPlanTaskIdRef.current) setQueuedPlanRefresh({ taskId: p.taskId });
        if (p.approvalId && (p.status === 'allowed' || p.status === 'denied')) {
          const resolvedAt = new Date().toISOString();
          const decisionNote = p.note ?? p.decisionNote;
          const patch: {
            status: 'allowed' | 'denied';
            decisionNote?: string | null;
            resolvedAt: string;
          } = { status: p.status, resolvedAt };
          if (decisionNote !== undefined) patch.decisionNote = decisionNote ?? null;
          recordApprovalOverride(p.approvalId, patch, p.taskId);
        }
        scheduleWorkspaceRefresh(350);
        if (selectedTaskIdRef.current && (!p.taskId || p.taskId === selectedTaskIdRef.current)) {
          void refreshTaskDetailRef.current(selectedTaskIdRef.current);
        }
      }
      if (frame.type === 'thread.queue.updated') {
        const p = (frame.payload ?? {}) as {
          taskId?: string;
          items?: ThreadQueueItem[];
          revision?: number;
          queueRevision?: number;
        };
        if (p.taskId && Array.isArray(p.items)) {
          applyAuthoritativeQueueForTask(p.taskId, p.items, readQueueRevision(p));
        }
      }
      if (frame.type === 'thread.checkpoint.created') {
        const p = (frame.payload ?? {}) as { taskId?: string; checkpoint?: ThreadCheckpointItem };
        if (p.taskId && p.checkpoint) {
          checkpointEpochByTaskRef.current.set(
            p.taskId,
            (checkpointEpochByTaskRef.current.get(p.taskId) ?? 0) + 1,
          );
          const upsertCp = (list: ThreadCheckpointItem[] | undefined): ThreadCheckpointItem[] => {
            const prevList = Array.isArray(list) ? list : [];
            const idx = prevList.findIndex((c) => c.turnSeq === p.checkpoint!.turnSeq);
            if (idx >= 0) {
              const copy = [...prevList];
              copy[idx] = p.checkpoint!;
              return copy;
            }
            return [...prevList, p.checkpoint!].sort((a, b) => a.turnSeq - b.turnSeq);
          };
          const cached = taskDetailCacheRef.current.get(p.taskId);
          if (cached) {
            cacheTaskDetail({ ...cached, checkpoints: upsertCp(cached.checkpoints) });
          }
          setTaskDetail((prev) => {
            if (!prev || prev.task.id !== p.taskId) return prev;
            return { ...prev, checkpoints: upsertCp(prev.checkpoints) };
          });
        }
      }
      if (frame.type === 'host.event' && frame.payload) {
        const ev = frame.payload as {
          id?: string;
          seq?: number;
          sessionId?: string | null;
          taskId?: string | null;
          eventType?: string;
          ts?: string;
          payload?: Record<string, unknown>;
        };
        const isLifecycleEvent =
          ev.eventType === 'status' ||
          ev.eventType === 'error' ||
          ev.eventType === 'approval_request';
        if (isLifecycleEvent) {
          scheduleWorkspaceRefresh(350);
        }
        const id = ev.taskId;
        if (!id || id !== selectedTaskIdRef.current || typeof ev.seq !== 'number' || !Number.isFinite(ev.seq) || !ev.eventType) return;
        const sessionId = ev.sessionId ?? null;
        const payloadObj = ev.payload ?? {};
        const createdAt = ev.ts ?? new Date().toISOString();
        const rawMsgText = typeof payloadObj.text === 'string' ? payloadObj.text : '';
        const isSupervisorWakePrompt =
          ev.eventType === 'message' &&
          payloadObj.role === 'user' &&
          /^\s*\[SUPERVISOR_WAKE\]/i.test(rawMsgText);
        if (isSupervisorWakePrompt && sessionId) {
          knownSupervisorSessionIdsRef.current.add(sessionId);
        }

        const cached = taskDetailCacheRef.current.get(id);
        const matchedSession =
          cached && sessionId ? cached.sessions.find((s) => s.id === sessionId) : undefined;
        const isKnownLiveSupervisorSession = Boolean(
          sessionId && knownSupervisorSessionIdsRef.current.has(sessionId),
        );
        const isIsolatedSupervisorEvent =
          cached?.task.role !== 'supervisor' &&
          (matchedSession?.role === 'supervisor' ||
            isKnownLiveSupervisorSession ||
            isSupervisorWakePrompt);

        if (isIsolatedSupervisorEvent) {
          const isTerminalSupError =
            ev.eventType === 'error' &&
            payloadObj.willRetry !== true &&
            payloadObj.will_retry !== true;
          if (!isTerminalSupError) {
            if (isSupervisorWakePrompt && cached) {
              const prevSum = cached.supervisorSummary ?? { sessionCount: 1, wakeCount: 0 };
              const hasSes = sessionId ? cached.sessions.some((s) => s.id === sessionId) : true;
              const nextSessions =
                !hasSes && sessionId
                  ? [
                      ...cached.sessions,
                      {
                        id: sessionId,
                        harness: cached.task.harness,
                        role: 'supervisor',
                        model: cached.task.model,
                        effort: cached.task.effort,
                        status: 'running',
                        externalThreadId: null,
                        parentSessionId: null,
                        handoffSummary: null,
                      },
                    ]
                  : cached.sessions;
              const nextSupSummary = {
                sessionCount: Math.max(1, prevSum.sessionCount + (hasSes ? 0 : 1)),
                wakeCount: prevSum.wakeCount + 1,
              };
              const updatedCached: TimelineDetail = {
                ...cached,
                sessions: nextSessions,
                supervisorSummary: nextSupSummary,
              };
              cacheTaskDetail(updatedCached);
              setTaskDetail((prev) =>
                prev?.task.id === id
                  ? { ...prev, sessions: nextSessions, supervisorSummary: nextSupSummary }
                  : prev,
              );
            }
            return;
          }
        }

        const frameEvent: TaskEventItem = {
          id: liveEventId(sessionId, ev.seq),
          seq: ev.seq,
          sessionId,
          eventType: ev.eventType,
          payload: payloadObj,
          createdAt,
        };
        // Publish the event set synchronously so a same-tick detail response
        // sees every frame, even before React commits the batched state updates.
        const buffered = bufferedEventsRef.current.get(id);
        const current = cached?.events ?? buffered ?? [];
        const { events, gap, hydratedIds } = insertLiveEvent(current, frameEvent, cached?.hydratedIds);
        if (events === current) return;
        if (cached) {
          let nextTurnIndex = cached.turnIndex;
          if (
            ev.eventType === 'message' &&
            payloadObj.role === 'user' &&
            !LIVE_INTERNAL_USER_PROMPT_RE.test(rawMsgText)
          ) {
            const cleanText = rawMsgText
              .replace(/<image\b[^>]*>[\s\S]*?<\/image>/gi, ' ')
              .replace(/<\/?image\b[^>]*>/gi, ' ')
              .trim();
            const hasAtts =
              Array.isArray(payloadObj.attachments) && payloadObj.attachments.length > 0;
            if (cleanText || hasAtts) {
              const persistedTurnId =
                typeof ev.id === 'string' && ev.id.trim() ? ev.id.trim() : frameEvent.id;
              const baseList = cached.turnIndex ?? [];
              if (!baseList.some((t) => t.id === persistedTurnId || t.seq === ev.seq)) {
                const display = cleanText || '[图片附件]';
                const oneLine = display.replace(/\s+/g, ' ').trim();
                nextTurnIndex = [
                  ...baseList,
                  {
                    id: persistedTurnId,
                    seq: ev.seq,
                    turnNumber: baseList.length + 1,
                    preview: oneLine.length > 120 ? `${oneLine.slice(0, 120)}…` : oneLine,
                    text: cleanText.slice(0, 2000),
                    timestamp: createdAt,
                    source: 'live' as const,
                  },
                ];
              }
            }
          }
          const nextCached: TimelineDetail = {
            ...cached,
            events,
            hydratedIds,
            ...(nextTurnIndex ? { turnIndex: nextTurnIndex } : {}),
          };
          cacheTaskDetail(nextCached);
          setTaskDetail((prev) =>
            prev?.task.id === id
              ? {
                  ...prev,
                  events,
                  hydratedIds,
                  ...(nextTurnIndex ? { turnIndex: nextTurnIndex } : {}),
                }
              : prev,
          );
          if (gap) {
            if (!hasLiveGap(cached?.events ?? [])) gapRecoveryRef.current = null;
            scheduleDetailRefresh(id, 1500, true);
          }
        } else {
          bufferedEventsRef.current.set(id, events);
        }
        if (isLifecycleEvent || (!cached && !buffered && !inFlightDetailRef.current.has(id))) {
          void refreshTaskDetailRef.current(id);
        }
      }
    });
    ws.connect();
    return () => {
      unsubPhase();
      unsubFrame();
      ws.disconnect();
      if (wsRef.current === ws) {
        wsRef.current = null;
        setWsClient(null);
      }
      if (trailingDetailTimerRef.current !== null) {
        window.clearTimeout(trailingDetailTimerRef.current);
        trailingDetailTimerRef.current = null;
        trailingDetailTargetRef.current = null;
      }
      if (workspaceRefreshTimerRef.current !== null) {
        window.clearTimeout(workspaceRefreshTimerRef.current);
        workspaceRefreshTimerRef.current = null;
      }
      if (externalRefreshTimerRef.current !== null) {
        window.clearTimeout(externalRefreshTimerRef.current);
        externalRefreshTimerRef.current = null;
      }
    };
  }, [
    userId,
    scheduleWorkspaceRefresh,
    scheduleExternalSessionsRefresh,
    scheduleDetailRefresh,
    cacheTaskDetail,
    applyTaskUpdate,
    applyAuthoritativeQueueForTask,
    recordApprovalOverride,
  ]);

  useEffect(() => {
    const restored = restoredSelectionRef.current;
    restoredSelectionRef.current = null;
    if (user && selectedTaskId) {
      // Rollback already restored the cached detail with the authoritative lifecycle receipt.
      if (restored === selectionRef.current && taskDetailCacheRef.current.has(selectedTaskId)) return;
      void refreshTaskDetail(selectedTaskId);
    } else if (!selectedTaskId) {
      setTaskDetail(null);
    }
  }, [user, selectedTaskId, refreshTaskDetail]);

  // Mark thread visited when opened
  const markThreadVisited = useCallback((next: WorkbenchSelection) => {
    if (next.kind === 'new') return;
    const key = next.kind === 'task' ? `task:${next.id}` : `ext:${next.id}`;
    const nowMs = Date.now();
    setVisitedAtByKey((prev) => {
      const updated = { ...prev, [key]: nowMs };
      try {
        localStorage.setItem('cc_visited_v3', JSON.stringify(updated));
      } catch {
        // ignore
      }
      return updated;
    });
    if (next.kind === 'task') {
      void tasksApi
        .updateLifecycle(next.id, { markVisited: true })
        .then((updated) => {
          applyTaskUpdate(updated.id, { lastVisitedAt: updated.lastVisitedAt });
        })
        .catch(() => {});
    }
  }, [applyTaskUpdate]);

  const handleSelectSession = useCallback(
    (next: WorkbenchSelection) => {
      hasAutoSelectedRef.current = true;
      updateSelection(next);
      markThreadVisited(next);
    },
    [markThreadVisited, updateSelection],
  );

  // Deep-link support from Web Push notifications (/?task=...&approval=...&view=subscriptions) — consume ONCE and clean URL
  const deepLinkRef = useRef<{
    taskId: string | null;
    approvalId: string | null;
    feedbackId: string | null;
    view: string | null;
    taskConsumed: boolean;
    approvalConsumed: boolean;
    feedbackConsumed: boolean;
    viewConsumed: boolean;
  } | null>(null);
  if (deepLinkRef.current === null && typeof window !== 'undefined') {
    const sp = new URLSearchParams(window.location.search);
    const vParam = sp.get('view') || sp.get('tab');
    deepLinkRef.current = {
      taskId: sp.get('task'),
      approvalId: sp.get('approval'),
      feedbackId: sp.get('feedback'),
      view: vParam,
      taskConsumed: false,
      approvalConsumed: false,
      feedbackConsumed: false,
      viewConsumed: false,
    };
  }

  const refreshFeedbackList = useCallback(async () => {
    setFeedbackLoading(true);
    setFeedbackError(null);
    try {
      const res = await learningsApi.listFeedbacks({ limit: 40 });
      setFeedbacks(res.items);
      setFeedbackServerSummary(res.summary);
    } catch (err) {
      setFeedbackError(formatUiError(err, '加载反馈与自优化记录失败'));
    } finally {
      setFeedbackLoading(false);
    }
  }, []);

  const feedbackSummary = useMemo<FeedbackSummaryCounts>(() => {
    if (feedbackServerSummary) return feedbackServerSummary;
    let latestUpdatedAt: string | null = null;
    for (const item of feedbacks) {
      if (!latestUpdatedAt || item.updatedAt > latestUpdatedAt) {
        latestUpdatedAt = item.updatedAt;
      }
    }
    return {
      total: feedbacks.length,
      queued: feedbacks.filter((x) => x.status === 'queued').length,
      running: feedbacks.filter((x) => x.status === 'running').length,
      reviewReady: feedbacks.filter((x) => x.status === 'review_ready').length,
      completed: feedbacks.filter((x) => x.status === 'completed').length,
      failed: feedbacks.filter((x) => x.status === 'failed').length,
      discarded: feedbacks.filter((x) => x.status === 'discarded').length,
      latestUpdatedAt,
    };
  }, [feedbacks, feedbackServerSummary]);

  const markFeedbackSeen = useCallback((iso?: string) => {
    const stamp = iso || new Date().toISOString();
    setLastSeenFeedbackAt(stamp);
    try {
      localStorage.setItem('cc_feedback_last_seen_v1', stamp);
    } catch {
      // ignore
    }
  }, []);

  const openFeedbackModal = useCallback(
    (tab: 'submit' | 'history' = 'submit', highlightId: string | null = null) => {
      setFeedbackInitialTab(tab);
      setFeedbackHighlightId(highlightId);
      setFeedbackOpen(true);
      if (tab === 'history') {
        markFeedbackSeen();
      }
      void refreshFeedbackList().catch(() => {});
    },
    [markFeedbackSeen, refreshFeedbackList],
  );

  // Capture latest unhandled UI error text (sanitized) and live viewport size for feedback context
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onErr = (ev: ErrorEvent) => {
      if (ev.message) setRecentUiError(String(ev.message).slice(0, 300));
    };
    const onRej = (ev: PromiseRejectionEvent) => {
      const msg =
        ev.reason instanceof Error
          ? ev.reason.message
          : typeof ev.reason === 'string'
            ? ev.reason
            : '';
      if (msg) setRecentUiError(msg.slice(0, 300));
    };
    const onResize = () => {
      setViewportSnapshot({ w: window.innerWidth, h: window.innerHeight });
    };
    window.addEventListener('error', onErr);
    window.addEventListener('unhandledrejection', onRej);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('error', onErr);
      window.removeEventListener('unhandledrejection', onRej);
      window.removeEventListener('resize', onResize);
    };
  }, []);

  // Load feedback summary on login and poll gently only while feedback items are actively running/queued
  useEffect(() => {
    if (!user) return;
    void refreshFeedbackList().catch(() => {});
  }, [user, refreshFeedbackList]);

  const hasActiveFeedbackRuns = useMemo(
    () => feedbacks.some((f) => f.status === 'running' || f.status === 'queued'),
    [feedbacks],
  );

  useEffect(() => {
    if (!user || !hasActiveFeedbackRuns) return;
    const timer = window.setInterval(() => {
      void refreshFeedbackList().catch(() => {});
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [user, hasActiveFeedbackRuns, refreshFeedbackList]);

  const hasUnreadFeedbackResult = useMemo(() => {
    if (!feedbacks.length) return false;
    return feedbacks.some(
      (f) =>
        (f.status === 'completed' || f.status === 'review_ready' || f.status === 'failed') &&
        (!lastSeenFeedbackAt || f.updatedAt > lastSeenFeedbackAt),
    );
  }, [feedbacks, lastSeenFeedbackAt]);

  const feedbackContextSnapshot = useMemo<FeedbackClientContext>(() => {
    const activeTaskObj = selectedTaskId
      ? tasks.find((t) => t.id === selectedTaskId) ?? null
      : null;
    const activeProjectObj = activeTaskObj?.projectId
      ? projects.find((p) => p.id === activeTaskObj.projectId) ?? null
      : selection.kind === 'new' && selection.projectId
        ? projects.find((p) => p.id === selection.projectId) ?? null
        : null;
    const vw = viewportSnapshot.w;
    const vh = viewportSnapshot.h;
    return {
      view: secondaryView ?? 'workbench',
      routePath: typeof window !== 'undefined' ? window.location.pathname : '/',
      activeTaskId: activeTaskObj?.id ?? null,
      activeTaskTitle: activeTaskObj?.title ?? null,
      activeHarness: activeTaskObj?.harness ?? null,
      activeModel: activeTaskObj?.model ?? null,
      activeProjectId: activeProjectObj?.id ?? null,
      activeProjectName: activeProjectObj?.name ?? null,
      viewportWidth: vw,
      viewportHeight: vh,
      deviceKind: vw !== null && vw <= 860 ? 'mobile' : 'desktop',
      themePreset,
      themeMode: theme,
      recentError: recentUiError,
    };
  }, [
    selectedTaskId,
    tasks,
    projects,
    selection,
    secondaryView,
    themePreset,
    theme,
    viewportSnapshot,
    recentUiError,
    feedbackOpen,
  ]);

  useEffect(() => {
    const onOpenSubscriptions = () => {
      setSettingsOpen(false);
      requestSecondaryView('subscriptions');
    };
    window.addEventListener('cc-agent:open-subscriptions', onOpenSubscriptions);
    return () => window.removeEventListener('cc-agent:open-subscriptions', onOpenSubscriptions);
  }, [requestSecondaryView]);

  useEffect(() => {
    if (!user || !deepLinkRef.current) return;
    const dl = deepLinkRef.current;
    let urlDirty = false;
    if (dl.taskId && !dl.taskConsumed) {
      dl.taskConsumed = true;
      handleSelectSession({ kind: 'task', id: dl.taskId });
      urlDirty = true;
    }
    if (dl.view && !dl.viewConsumed) {
      dl.viewConsumed = true;
      if (dl.view === 'subscriptions') {
        requestSecondaryView('subscriptions');
        urlDirty = true;
      } else if (dl.view === 'usage') {
        requestSecondaryView('usage');
        urlDirty = true;
      } else if (dl.view === 'quotas') {
        openSettingsModal('quotas');
        urlDirty = true;
      }
    }
    if (dl.approvalId && !dl.approvalConsumed && approvals.length > 0) {
      const hit = approvals.find((a) => a.id === dl.approvalId);
      dl.approvalConsumed = true;
      if (hit) setActiveApprovalId(hit.id);
      urlDirty = true;
    }
    if (dl.feedbackId && !dl.feedbackConsumed) {
      dl.feedbackConsumed = true;
      openFeedbackModal('history', dl.feedbackId);
      urlDirty = true;
    }
    if (urlDirty && (!dl.approvalId || dl.approvalConsumed)) {
      try {
        const nextUrl = new URL(window.location.href);
        nextUrl.searchParams.delete('task');
        nextUrl.searchParams.delete('approval');
        nextUrl.searchParams.delete('feedback');
        nextUrl.searchParams.delete('view');
        nextUrl.searchParams.delete('tab');
        const cleaned =
          nextUrl.pathname +
          (nextUrl.searchParams.toString() ? `?${nextUrl.searchParams.toString()}` : '') +
          nextUrl.hash;
        window.history.replaceState(window.history.state, '', cleaned);
      } catch {
        // ignore
      }
    }
  }, [user, approvals, handleSelectSession, openFeedbackModal, requestSecondaryView]);

  useEffect(() => {
    if (activeApprovalId && !activeApproval) {
      setActiveApprovalId(null);
      showToast('审批已从最新列表移除，请查看会话状态', { tone: 'warning' });
    }
  }, [activeApprovalId, activeApproval, showToast]);

  // Signal global overlay state so Dharma wooden-fish & HostOfflineNotifications yield to active modals
  const hasGlobalOverlay =
    jumpOpen ||
    settingsOpen ||
    shortcutsHelpOpen ||
    feedbackOpen ||
    Boolean(secondaryView) ||
    newTaskOpen ||
    addProjectOpen ||
    Boolean(activeApproval) ||
    Boolean(takeoverConflict);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (hasGlobalOverlay) {
      document.documentElement.setAttribute('data-overlay-open', '1');
    } else {
      document.documentElement.removeAttribute('data-overlay-open');
    }
    return () => {
      document.documentElement.removeAttribute('data-overlay-open');
    };
  }, [hasGlobalOverlay]);

  useBackDismiss(Boolean(secondaryView), requestCloseSecondaryView, 'secondary-view');
  useBackDismiss(Boolean(takeoverConflict), () => {
    if (!takeoverBusy) setTakeoverConflict(null);
  }, 'takeover-conflict');

  useEffect(() => {
    if (!secondaryView) return;
    const d1 = secondaryBackdropRef.current ? attachBackdropTouchLock(secondaryBackdropRef.current) : undefined;
    const d2 = secondaryCardRef.current
      ? attachTouchScrollGuard(secondaryCardRef.current, {
          verticalScrollSelectors: ['.v3-secondary-modal-body', '.cc-review-tree'],
          horizontalScrollSelectors: ['.cc-diff-table', '.cc-secondary-tabs', 'pre'],
        })
      : undefined;
    return () => {
      d1?.();
      d2?.();
    };
  }, [secondaryView]);

  useModalFocus({
    open: Boolean(takeoverConflict),
    containerRef: takeoverCardRef,
    onClose: () => setTakeoverConflict(null),
    canClose: !takeoverBusy,
  });

  useModalFocus({
    open: Boolean(secondaryView),
    containerRef: secondaryCardRef,
    onClose: requestCloseSecondaryView,
    canClose: !secondaryBusy,
    handleEscape: false,
  });

  useEffect(() => {
    if (!takeoverConflict) return;
    const d1 = takeoverBackdropRef.current ? attachBackdropTouchLock(takeoverBackdropRef.current) : undefined;
    const d2 = takeoverCardRef.current ? attachTouchScrollGuard(takeoverCardRef.current) : undefined;
    return () => {
      d1?.();
      d2?.();
    };
  }, [takeoverConflict]);

  const handleRefreshChannels = useCallback(async () => {
    try {
      const chRes = await modelChannelsApi.list();
      setModelChannels(chRes.items);
    } catch (err) {
      showToast(`刷新模型渠道列表失败：${formatUiError(err)}`, { tone: 'warning' });
    }
  }, [showToast]);

  const handleProbeChannelModels = useCallback(
    async (channelId: string) => {
      let probeFailureMessage: string | null = null;
      try {
        const current = modelChannels.find((c) => c.id === channelId);
        const preferredHostId =
          hosts.find((h) => h.id === selectedHostId && h.online)?.id ??
          hosts.find((h) => h.online && !h.revokedAt)?.id;
        const rep = await modelChannelsApi.probe({
          channelId,
          preferredHostId,
          verifyInference: false,
        });
        const discovered = Array.isArray(rep.discoveredModels) ? rep.discoveredModels : [];
        if (rep.ok && discovered.length > 0 && current) {
          const existingIds = new Set(current.models.map((m) => m.id));
          const discoveredNew = discovered.filter((m) => !existingIds.has(m.id));
          if (discoveredNew.length > 0) {
            const merged = [
              ...current.models,
              ...discoveredNew.map((m, idx) => ({
                id: m.id,
                displayName: m.displayName || m.id,
                isDefault: current.models.length === 0 && idx === 0,
              })),
            ].slice(0, 200);
            await modelChannelsApi.update(channelId, { models: merged });
          }
        }
        await handleRefreshChannels();
        if (rep.ok) {
          showToast(`已刷新渠道模型目录（共发现 ${discovered.length} 个模型 · ${rep.latencyMs}ms）`);
        } else {
          probeFailureMessage = formatUiError(
            rep.error,
            '请检查 Base URL、API Key、模型 ID 与宿主机网络连通性后重试',
          );
        }
      } catch (err) {
        const friendly = formatUiError(
          err,
          '渠道探测失败，请检查宿主机在线状态、Base URL 与 API Key 后重试',
        );
        showToast(`渠道探测失败：${friendly}`, { tone: 'error' });
        throw err;
      }
      if (probeFailureMessage) {
        showToast(`渠道探测失败：${probeFailureMessage}`, { tone: 'error' });
        throw new Error(probeFailureMessage);
      }
    },
    [modelChannels, hosts, selectedHostId, handleRefreshChannels, showToast],
  );

  const handleRefreshModels = useCallback(
    async (hostId?: string | null, harness?: HarnessKind) => {
      const scopeToken = modelRefreshScopeTokenRef.current++;
      const scope: ModelRefreshScope & { token: number } = {
        token: scopeToken,
        hostId: hostId ?? null,
        harness: harness ?? null,
      };
      setModelRefreshScopes((prev) => [...prev, scope]);
      setModelsRefreshing(true);
      try {
        const res = await modelsApi.refresh({
          ...(hostId ? { hostId } : {}),
          ...(harness ? { harness } : {}),
        });
        if (Array.isArray(res.items)) {
          setModelCatalogs((prev) => {
            if (!hostId) return res.items;
            const others = prev.filter((x) => x.hostId !== hostId);
            return [...others, ...res.items];
          });
          showToast(
            harness
              ? `已刷新 ${harness.toUpperCase()} 模型目录`
              : `已刷新宿主机模型目录（${res.items.length} 条快照）`,
          );
        }
      } catch (err) {
        const friendly = formatUiError(err, '刷新模型目录失败，请检查宿主机在线状态后重试');
        showToast(`刷新模型目录失败：${friendly}`, { tone: 'error' });
        throw err;
      } finally {
        setModelRefreshScopes((prev) => prev.filter((s) => s.token !== scopeToken));
        setModelsRefreshing(false);
      }
    },
    [showToast],
  );

  async function handleDiscoverWorkspace() {
    setSyncing(true);
    try {
      await projectsApi.discover();
      await refreshWorkspace();
      showToast('已同步宿主机项目与本地 CLI 会话', { tone: 'success' });
    } catch (err) {
      showToast(`同步工作区失败：${formatUiError(err)}`, { tone: 'error' });
    } finally {
      setSyncing(false);
    }
  }

  function setExternalLifecycle(item: UnifiedSessionItem, state: 'active' | 'settled') {
    recordLifecyclePatch(item.key, { lifecycleState: state });
    setExternalSessions((prev) => prev.map((ext) =>
      ext.id === item.id ? { ...ext, lifecycleState: state } : ext,
    ));
    setLocalSettledKeys((prev) => {
      const remaining = prev.filter((key) => key !== item.key);
      const next = state === 'settled' ? [item.key, ...remaining] : remaining;
      try {
        localStorage.setItem('cc_settled_ext_v3', JSON.stringify(next));
      } catch {
        // The server remains authoritative when storage is unavailable.
      }
      return next;
    });
  }

  // Every caller takes the same synchronous lock before applying an optimistic patch.
  async function writeSessionLifecycle(item: UnifiedSessionItem, change: LifecycleChange, label: string) {
    const operations = lifecycleOperationsRef.current;
    const previous: LifecycleFields = {
      ...(change.pinned !== undefined ? {
        pinnedAt: item.task?.pinnedAt ?? null, pinOrder: item.task?.pinOrder ?? null,
      } : {}),
      ...(change.lifecycleState ? { lifecycleState: item.lifecycleState } : {}),
    };
    const optimistic: LifecycleFields = {
      ...(change.pinned !== undefined ? {
        pinnedAt: change.pinned ? new Date().toISOString() : null,
        pinOrder: change.pinned ? item.pinOrder : null,
      } : {}),
      ...(change.lifecycleState ? { lifecycleState: change.lifecycleState } : {}),
    };
    const operation = { optimistic, label, slow: false };
    lastLifecycleWriteRef.current.set(item.key, Symbol(item.key));
    operations.set(item.key, operation);
    setLifecycleOperations(new Map(operations));
    const timer = window.setTimeout(() => {
      if (operations.get(item.key) !== operation) return;
      operation.slow = true;
      setLifecycleOperations(new Map(operations));
    }, 150);

    try {
      if (item.kind === 'task') {
        applyTaskUpdate(item.id, optimistic);
        const updated = await tasksApi.updateLifecycle(item.id, change);
        const current = unifiedSessionsRef.current.find((session) => session.key === item.key);
        applyTaskUpdate(item.id, {
          lifecycleState: updated.lifecycleState,
          pinnedAt: updated.pinnedAt,
          pinOrder: updated.pinOrder,
          isResident: updated.isResident,
          residentKind: updated.residentKind,
          ...(current?.task?.title === item.task?.title ? { title: updated.title } : {}),
          ...(change.lifecycleState === 'active' && updated.lifecycleState === 'active'
            ? { updatedAt: updated.updatedAt } : {}),
        });
        return {
          confirmed: (change.pinned === undefined || Boolean(updated.pinnedAt) === change.pinned)
            && (change.lifecycleState === undefined || updated.lifecycleState === change.lifecycleState),
          title: updated.title,
          isResident: updated.isResident,
        };
      }
      const lifecycleState = change.lifecycleState!;
      setExternalLifecycle(item, lifecycleState);
      const receipt = await externalApi.updateLifecycle(item.id, { lifecycleState });
      setExternalLifecycle(item, receipt.lifecycleState);
      return { confirmed: receipt.lifecycleState === lifecycleState, title: item.title, isResident: false };
    } catch (err) {
      if (item.kind === 'task') applyTaskUpdate(item.id, previous);
      else setExternalLifecycle(item, item.lifecycleState);
      throw err;
    } finally {
      window.clearTimeout(timer);
      operations.delete(item.key);
      setLifecycleOperations(new Map(operations));
    }
  }

  function restoreLifecycleSelection(transition: SelectionReturn | undefined) {
    if (!transition || selectionRef.current !== transition.fallback) return;
    const previous = transition.previous;
    if (previous.kind !== 'new') {
      const key = `${previous.kind === 'task' ? 'task' : 'ext'}:${previous.id}`;
      if (lifecycleChangesRef.current.get(key)?.fields.lifecycleState === 'settled') return;
    }
    restoredSelectionRef.current = transition.previous;
    updateSelection(transition.previous);
  }

  async function changeSessionLifecycle(
    item: UnifiedSessionItem,
    change: LifecycleChange,
    undo?: { returnTo?: SelectionReturn },
  ): Promise<boolean> {
    const current = unifiedSessionsRef.current.find((session) => session.key === item.key);
    if (!current || lifecycleOperationsRef.current.has(item.key)) return false;
    const archiving = change.lifecycleState === 'settled';
    if (current.isResident && (archiving || change.pinned === false)) {
      showToast(RESIDENT_LIFECYCLE_REASON, { tone: 'info' });
      return false;
    }
    if ((change.pinned === undefined || change.pinned === current.pinned)
      && (change.lifecycleState === undefined || change.lifecycleState === current.lifecycleState)) return false;

    const previous = selectionRef.current;
    const transition = archiving && selectionMatchesSession(previous, current)
      ? { previous, fallback: pickNextActiveSelection(new Set([item.key]), current.projectId, current.hostId) }
      : undefined;
    const verb = change.pinned !== undefined
      ? (change.pinned ? '置顶' : '取消置顶')
      : (archiving ? '归档' : '恢复');
    const request = writeSessionLifecycle(current, change, `${verb}「${current.title}」`);
    const writeId = lastLifecycleWriteRef.current.get(item.key);
    if (transition) updateSelection(transition.fallback);

    try {
      const receipt = await request;
      if (!receipt.confirmed) {
        restoreLifecycleSelection(transition);
        showToast(
          receipt.isResident ? RESIDENT_LIFECYCLE_REASON : `未能${verb}「${current.title}」，已同步服务端状态`,
          { tone: 'warning' },
        );
        return false;
      }
      if (transition && selectionRef.current === transition.fallback) markThreadVisited(transition.fallback);
      if (undo) {
        restoreLifecycleSelection(undo.returnTo);
      } else {
        const reverse: LifecycleChange = {
          ...(change.pinned !== undefined ? { pinned: current.pinned } : {}),
          ...(change.lifecycleState !== undefined ? { lifecycleState: current.lifecycleState } : {}),
        };
        showToast(`已${verb}「${receipt.title}」${change.lifecycleState === 'active' && change.pinned === undefined ? '到活跃列表' : ''}`, () => {
          if (lastLifecycleWriteRef.current.get(item.key) === writeId) {
            void changeSessionLifecycle(item, reverse, { returnTo: transition });
          }
        });
      }
      return true;
    } catch (err) {
      restoreLifecycleSelection(transition);
      showToast(`${verb}「${current.title}」失败，已恢复原状态：${formatUiError(err)}`, {
        tone: 'error',
        actionLabel: '重试',
        undo: () => {
          if (lastLifecycleWriteRef.current.get(item.key) === writeId) {
            void changeSessionLifecycle(item, change, undo);
          }
        },
      });
      return false;
    }
  }

  function handleTogglePin(item: UnifiedSessionItem) {
    if (lifecycleOperationsRef.current.has(item.key)) return;
    if (item.kind === 'task') {
      void changeSessionLifecycle(item, { pinned: !item.pinned });
      return;
    }
    const applyLocal = (pinned: boolean) => {
      setLocalPinnedKeys((prev) => {
        const remaining = prev.filter((key) => key !== item.key);
        const next = pinned ? [item.key, ...remaining] : remaining;
        try {
          localStorage.setItem('cc_pinned_sessions', JSON.stringify(next));
        } catch {
          // Ignore unavailable local storage.
        }
        return next;
      });
    };
    applyLocal(!item.pinned);
    showToast(item.pinned ? `已取消置顶「${item.title}」` : `已置顶「${item.title}」`, () => applyLocal(item.pinned));
  }

  const pickNextActiveSelection = useCallback(
    (
      excludedKeys: ReadonlySet<string>,
      preferredProjectId: string | null,
      preferredHostId: string | null,
    ): WorkbenchSelection => {
      const remainingActive = unifiedSessionsRef.current.filter(
        (s) => !excludedKeys.has(s.key) && s.lifecycleState !== 'settled'
          && lifecycleOperationsRef.current.get(s.key)?.optimistic.lifecycleState !== 'settled',
      );
      const nextItem =
        (preferredProjectId
          ? remainingActive.find((s) => s.projectId === preferredProjectId)
          : undefined) ??
        (preferredHostId
          ? remainingActive.find((s) => s.hostId === preferredHostId)
          : undefined) ??
        remainingActive[0];
      if (nextItem) {
        return nextItem.kind === 'task'
          ? { kind: 'task', id: nextItem.id }
          : { kind: 'external', id: nextItem.id };
      }
      return { kind: 'new', projectId: preferredProjectId ?? inheritedProjectId };
    },
    [inheritedProjectId],
  );

  function handleToggleSettle(item: UnifiedSessionItem) {
    return changeSessionLifecycle(item, { lifecycleState: item.lifecycleState === 'settled' ? 'active' : 'settled' });
  }

  function handleRestoreAndPin(item: UnifiedSessionItem) {
    if (item.kind === 'task') {
      void changeSessionLifecycle(item, { lifecycleState: 'active', pinned: true });
    } else {
      void changeSessionLifecycle(item, { lifecycleState: 'active' }).then((restored) => {
        if (restored) handleTogglePin(item);
      });
    }
  }

  const handleRenameSession = useCallback(
    (
      item: Pick<UnifiedSessionItem, 'kind' | 'id' | 'key' | 'title'>,
      nextTitle: string,
    ) => {
      const clean = nextTitle.trim().slice(0, 160);
      if (!clean || clean === item.title) return;
      const prevTitle = item.title;
      if (item.kind === 'task') {
        const updateTitle = (val: string, expected?: string) => {
          const change = (task: TaskItem) =>
            task.id === item.id && (expected === undefined || task.title === expected)
              ? { ...task, title: val }
              : task;
          setTasks((prev) => prev.map(change));
          setTaskDetail((prev) =>
            prev && prev.task.id === item.id ? { ...prev, task: change(prev.task) } : prev,
          );
          const cached = taskDetailCacheRef.current.get(item.id);
          if (cached) taskDetailCacheRef.current.set(item.id, { ...cached, task: change(cached.task) });
        };
        const apply = (val: string, fallback: string) => {
          updateTitle(val);
          void tasksApi.updateSettings(item.id, { title: val }).catch(() => {
            updateTitle(fallback, val);
            showToast('重命名未同步，已恢复上次标题', { tone: 'error' });
            void refreshWorkspace();
          });
        };
        apply(clean, prevTitle);
        showToast(`已重命名为「${clean}」`, () => apply(prevTitle, clean));
      } else {
        const prevOverride = customTitlesByKey[item.key];
        const applyLocal = (val: string | undefined) => {
          setCustomTitlesByKey((prev) => {
            const next = { ...prev };
            if (val) next[item.key] = val;
            else delete next[item.key];
            try {
              localStorage.setItem('cc_custom_titles_v3', JSON.stringify(next));
            } catch {
              // ignore
            }
            return next;
          });
        };
        applyLocal(clean);
        showToast(`已重命名为「${clean}」`, () => applyLocal(prevOverride));
      }
    },
    [customTitlesByKey, refreshWorkspace, showToast],
  );

  const handleSnoozeSession = useCallback(
    (item: UnifiedSessionItem, untilMs: number | null) => {
      const prevVal = snoozedUntilByKey[item.key];
      const apply = (val: number | undefined) => {
        setSnoozedUntilByKey((prev) => {
          const next = { ...prev };
          if (val === undefined) delete next[item.key];
          else next[item.key] = val;
          try {
            localStorage.setItem('cc_snoozed_v3', JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        });
      };
      apply(untilMs === null ? undefined : untilMs);
      const msg =
        untilMs === null
          ? `已取消延后「${item.title}」`
          : untilMs === 0
            ? `已无限期延后「${item.title}」（遇审批或异常自动唤醒）`
            : `已延后「${item.title}」（遇审批或异常自动唤醒）`;
      showToast(msg, () => apply(prevVal));
    },
    [snoozedUntilByKey, showToast],
  );

  async function runLifecycleBatch(
    requested: UnifiedSessionItem[],
    state: 'active' | 'settled',
    returnTo?: SelectionReturn,
  ) {
    if (batchLifecycleRef.current) return;
    const requestedKeys = new Set(requested.map((item) => item.key));
    const eligible = unifiedSessionsRef.current.filter((item) =>
      requestedKeys.has(item.key)
      && !lifecycleOperationsRef.current.has(item.key)
      && (state === 'settled' ? canBatchSettleSession(item) : item.lifecycleState === 'settled'),
    );
    if (!eligible.length) return;

    const archiving = state === 'settled';
    const verb = archiving ? '归档' : '恢复';
    const previous = selectionRef.current;
    const selected = archiving && eligible.find((item) => selectionMatchesSession(previous, item));
    const transition = selected
      ? {
          previous,
          fallback: pickNextActiveSelection(new Set(eligible.map((item) => item.key)), selected.projectId, selected.hostId),
        }
      : undefined;

    batchLifecycleRef.current = true;
    setBatchLifecycle(true);
    const requests = eligible.map((item) => writeSessionLifecycle(item, { lifecycleState: state }, `批量${verb}`));
    const writeIds = new Map(eligible.map((item) => [item.key, lastLifecycleWriteRef.current.get(item.key)]));
    const applicable = (item: UnifiedSessionItem) => lastLifecycleWriteRef.current.get(item.key) === writeIds.get(item.key);
    if (transition) updateSelection(transition.fallback);
    const results = await Promise.allSettled(requests);
    batchLifecycleRef.current = false;
    setBatchLifecycle(false);

    const successful = eligible.filter((_, index) => {
      const result = results[index];
      return result.status === 'fulfilled' && result.value.confirmed;
    });
    const successfulKeys = new Set(successful.map((item) => item.key));
    const failed = eligible.filter((item) => !successfulKeys.has(item.key));
    const selectedSucceeded = selected && successful.includes(selected);
    if (selected && applicable(selected) && transition && selectionRef.current === transition.fallback) {
      if (selectedSucceeded) markThreadVisited(transition.fallback);
      else restoreLifecycleSelection(transition);
    }
    if (returnTo && successful.some((item) => selectionMatchesSession(returnTo.previous, item))) {
      restoreLifecycleSelection(returnTo);
    }

    if (failed.length) {
      showToast(`${failed.length} 个会话${verb}失败`, {
        tone: 'error',
        actionLabel: '重试失败项',
        undo: () => void runLifecycleBatch(failed.filter(applicable), state, returnTo),
      });
    }
    if (successful.length) {
      const message = `已${verb} ${successful.length} 个会话`;
      if (archiving) {
        showToast(message, () => void runLifecycleBatch(successful.filter(applicable), 'active', selectedSucceeded ? transition : undefined));
      } else {
        showToast(message);
      }
    }
  }

  function handleBatchSettleCompleted(items: UnifiedSessionItem[]) {
    void runLifecycleBatch(items, 'settled');
  }

  const handleDropFilesOnSession = useCallback(
    (item: UnifiedSessionItem, files: File[]) => {
      if (files.length === 0) return;
      handleSelectSession(
        item.kind === 'task' ? { kind: 'task', id: item.id } : { kind: 'external', id: item.id },
      );
      setPendingDroppedFiles({ files, seq: Date.now() });
      showToast(`已将 ${files.length} 个文件挂载到「${item.title}」输入框`);
    },
    [handleSelectSession, showToast],
  );

  const handleConsumeDroppedFiles = useCallback(() => {
    setPendingDroppedFiles(null);
  }, []);

  const openNewTaskModal = useCallback((projectId?: string | null) => {
    setNewTaskDefaultProjectId(projectId ?? null);
    setNewTaskOpen(true);
  }, []);

  const openAddProjectModal = useCallback(
    (hostId?: string | null, fromNewSession = false) => {
      setAddProjectHostId(hostId ?? selectedHostId);
      setAddProjectFromNewSession(fromNewSession);
      setAddProjectOpen(true);
    },
    [selectedHostId],
  );

  const startNewThreadInContext = useCallback(() => {
    openNewTaskModal(inheritedProjectId);
  }, [openNewTaskModal, inheritedProjectId]);
  startNewInContextRef.current = startNewThreadInContext;

  const stepActiveThread = useCallback(
    (dir: -1 | 1) => {
      const activeList = unifiedSessions.filter((s) => s.lifecycleState !== 'settled');
      if (activeList.length === 0) return;
      const curIdx = activeList.findIndex(
        (s) =>
          (selection.kind === 'task' && s.kind === 'task' && s.id === selection.id) ||
          (selection.kind === 'external' && s.kind === 'external' && s.id === selection.id),
      );
      const nextIdx =
        curIdx === -1
          ? dir > 0
            ? 0
            : activeList.length - 1
          : (curIdx + dir + activeList.length) % activeList.length;
      const target = activeList[nextIdx];
      if (!target) return;
      handleSelectSession(
        target.kind === 'task' ? { kind: 'task', id: target.id } : { kind: 'external', id: target.id },
      );
    },
    [unifiedSessions, selection, handleSelectSession],
  );
  stepActiveThreadRef.current = stepActiveThread;

  const handleTasksCreatedInBackground = useCallback(
    (createdList: TaskItem[]) => {
      if (createdList.length === 0) return;
      setTasks((prev) => {
        const createdIds = new Set(createdList.map((t) => t.id));
        return [...createdList, ...prev.filter((x) => !createdIds.has(x.id))];
      });
      void refreshWorkspace();
      const first = createdList[0]!;
      const msg =
        createdList.length > 1
          ? `已在后台并行启动 ${createdList.length} 个 Worktree 会话`
          : `已在后台启动「${first.title}」`;
      showToast(
        msg,
        () => handleSelectSession({ kind: 'task', id: first.id }),
        createdList.length > 1 ? '查看首个 →' : '查看会话 →',
      );
    },
    [handleSelectSession, refreshWorkspace, showToast],
  );

  const handleConsumeWorkspaceCommand = useCallback(() => {
    setWorkspaceCommandReq(null);
  }, []);

  const activePaletteProjectId = useMemo(() => {
    if (selection.kind === 'task') {
      return tasks.find((t) => t.id === selection.id)?.projectId ?? projects[0]?.id ?? null;
    }
    if (selection.kind === 'new') {
      return selection.projectId ?? projects[0]?.id ?? null;
    }
    return projects[0]?.id ?? null;
  }, [selection, tasks, projects]);

  async function handleRestartThread(item: UnifiedSessionItem) {
    if (item.kind !== 'task') return;
    handleSelectSession({ kind: 'task', id: item.id });
    try {
      await tasksApi.sendMessage(item.id, '请继续上次中断的任务并汇报当前状态。');
      await refreshWorkspace();
      await refreshTaskDetail(item.id);
      showToast(`已重启并恢复「${item.title}」`);
    } catch {
      showToast('重启失败，请检查宿主机在线状态');
    }
  }

  async function handleTakeoverExternal(
    ext: ExternalSessionItem,
    force = false,
    opts?: {
      initialPrompt?: string;
      resumeInterrupted?: boolean;
      targetHarness?: HarnessKind;
      targetChannelId?: string | null;
      model?: string;
      effort?: string;
      permissionLevel?: PermissionLevel;
      collaborationMode?: 'plan' | 'default';
      bridgeMcpNames?: string[];
      bridgeSkillSlugs?: string[];
      attachments?: Array<{ name: string; mimeType: string; dataBase64: string }>;
    },
    onConfirmed?: () => void,
  ) {
    setTakeoverBusy(true);
    try {
      const res = await externalApi.takeover(ext.id, { force, ...(opts ?? {}) });
      setTakeoverConflict(null);
      onConfirmed?.();
      hasAutoSelectedRef.current = true;
      if (selectionRef.current.kind === 'external' && selectionRef.current.id === ext.id) {
        updateSelection({ kind: 'task', id: res.taskId });
      }
      await refreshWorkspace();
      if (selectedTaskIdRef.current === res.taskId) await refreshTaskDetail(res.taskId);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setTakeoverConflict({ ext, reason: err.message, opts, onConfirmed });
        return false;
      } else {
        throw err;
      }
    } finally {
      setTakeoverBusy(false);
    }
  }

  function openApprovalFile(filePath: string, line?: number) {
    if (
      !activeApproval ||
      activeApproval.status !== 'pending' ||
      decidingApprovalId === activeApproval.id
    ) {
      return;
    }
    setActiveApprovalId(null);
    if (selectedTaskId !== activeApproval.taskId) {
      handleSelectSession({ kind: 'task', id: activeApproval.taskId });
    }
    setWorkspaceCommandReq({ kind: 'open_file', path: filePath, line, seq: Date.now() });
  }

  const refreshApprovalState = useCallback(async (id: string, taskId: string) => {
    const errors = await Promise.all([readWorkspace(), readTaskDetail(taskId, true)]);
    const failed = errors.filter(Boolean);
    if (failed.length > 0) throw new Error(failed.join('；'));
    if (approvalOverridesRef.current.get(id)?.patch.readbackPending) {
      throw new Error('审批状态仍在同步，请稍后重试。');
    }
  }, [readWorkspace, readTaskDetail]);

  async function handleDecideApproval(id: string, decision: ApprovalDecisionKind, note?: string) {
    const localApproval =
      approvals.find((a) => a.id === id) ??
      taskDetail?.approvals?.find((a) => a.id === id) ??
      Array.from(taskDetailCacheRef.current.values())
        .flatMap((detail) => detail.approvals ?? [])
        .find((a) => a.id === id) ??
      null;
    if (approvalOverridesRef.current.has(id) || (localApproval && localApproval.status !== 'pending')) {
      throw new Error('该审批已处理，请刷新查看最新状态。');
    }
    const detailTaskId = localApproval?.taskId ?? selectedTaskIdRef.current;
    try {
      const res = await approvalsApi.decide(id, decision, note);
      const status = res?.status;
      if (status === 'allowed' || status === 'denied') {
        // Converge globally and in cached task detail immediately; detail refresh may fail later.
        const resolvedAt = new Date().toISOString();
        const localNote =
          localApproval?.category === 'user_question'
            ? redactQuestionDecisionNoteForLocal(note, localApproval.rawInputJson)
            : note;
        const patch: {
          status: 'allowed' | 'denied';
          decisionNote?: string | null;
          resolvedAt: string;
        } = { status, resolvedAt };
        if (localNote !== undefined) patch.decisionNote = localNote;
        recordApprovalOverride(id, patch, detailTaskId);
      }
    } catch (err) {
      const conflict = approvalDecisionConflict(err);
      if (conflict === 'remote' || conflict === 'expired') {
        if (!approvalOverridesRef.current.has(id)) {
          recordApprovalOverride(id, {
            status: 'denied',
            decisionNote: conflict === 'remote' ? '已在远端/桌面端处理' : '已失效',
            readbackPending: true,
          }, detailTaskId, conflict === 'expired');
        }
        void refreshWorkspace();
        if (detailTaskId) void refreshTaskDetail(detailTaskId);
      }
      throw err;
    }
    void refreshWorkspace();
    if (detailTaskId) void refreshTaskDetail(detailTaskId);
  }

  async function handleAllowAndUpgradeFullAuto(ap: ApprovalItem) {
    if (ap.status !== 'pending' || approvalOverridesRef.current.has(ap.id)) {
      throw new Error('该审批已处理，请刷新查看最新状态。');
    }
    const prevPerm =
      tasks.find((t) => t.id === ap.taskId)?.permissionLevel ?? 'auto_in_worktree';
    // Step 1: Switch session permission to `full_auto` FIRST so `session.set_permission` lands on Host
    // before the currently paused command resumes—and if this fails, the approval remains pending (no 409 on retry).
    await tasksApi.updateSettings(ap.taskId, { permissionLevel: 'full_auto' });
    try {
      await handleDecideApproval(ap.id, 'allow_once');
    } catch (error) {
      // Roll back `permissionLevel` if `decide` failed (e.g. 503 host offline / 504 timeout)
      // so the pending approval card remains honest and retryable in-place.
      if (prevPerm !== 'full_auto') {
        await tasksApi
          .updateSettings(ap.taskId, { permissionLevel: prevPerm })
          .catch(() => {});
      }
      await refreshWorkspace();
      if (selectedTaskIdRef.current) await refreshTaskDetail(selectedTaskIdRef.current);
      throw error;
    }
    showToast(
      `已允许本次操作，并将当前会话切换为「${getLocalPermissionLabel('full_auto')}」模式`,
      { tone: 'success' },
    );
  }

  async function handleSheetDecision(id: string, decision: ApprovalDecisionKind, note?: string) {
    setDecidingApprovalId(id);
    try {
      await handleDecideApproval(id, decision, note);
    } finally {
      setDecidingApprovalId(null);
    }
  }

  async function handleSheetAllowAndUpgradeFullAuto(ap: ApprovalItem) {
    setDecidingApprovalId(ap.id);
    try {
      await handleAllowAndUpgradeFullAuto(ap);
    } finally {
      setDecidingApprovalId(null);
    }
  }

  function toggleTheme() {
    const next = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    if (user) {
      setUser((prev) => (prev ? { ...prev, preferences: { ...prev.preferences, theme: next } } : prev));
      authApi.updatePreferences({ theme: next }).catch(() => {
        showToast('明暗模式已在本地切换，但同步到服务器失败');
      });
    }
  }

  function selectThemePreset(next: ThemePreset) {
    if (next === themePreset) return;
    setThemePreset(next);
    const def = getThemePresetDefinition(next);
    const subLabel = theme === 'dark' ? def.darkLabel : def.lightLabel;
    showToast(subLabel === def.name ? `已切换视觉风格：${def.name}` : `已切换视觉风格：${def.name}（${subLabel}）`);
    if (user) {
      setUser((prev) =>
        prev ? { ...prev, preferences: { ...prev.preferences, themePreset: next } } : prev,
      );
      authApi.updatePreferences({ themePreset: next }).catch(() => {
        showToast('主题风格已在本地切换，但同步到服务器失败');
      });
    }
  }

  function toggleThemePreset() {
    selectThemePreset(getNextThemePreset(themePreset));
  }

  async function handleLogout() {
    try {
      await authApi.logout();
      setSettingsOpen(false);
      setPendingSecondaryView(null);
      setPendingAutomationsLeaveTarget(null);
      setAutomationsHasUnsavedDraft(false);
      setPendingWorkflowsLeaveTarget(null);
      setWorkflowsHasUnsavedDraft(false);
      setPlanTask(null);
      openPlanTaskIdRef.current = null;
      setQueuedPlanRefresh(null);
      setCheckedPlanRefresh(null);
      setSecondaryView(null);
      setJumpOpen(false);
      setShortcutsHelpOpen(false);
      setAuthExpiredNotice(false);
      setUser(null);
      setWorkspaceInit('loading');
      setHosts([]);
      setTasks([]);
      setApprovals([]);
      approvalOverridesRef.current.clear();
      setActiveApprovalId(null);
      hasAutoSelectedRef.current = false;
    } catch (err) {
      showToast(`退出登录失败：${formatUiError(err)}`, { tone: 'error' });
    }
  }

  function openSettingsModal(tab: SettingsModalTab = 'hosts') {
    setSettingsTab(tab);
    setSettingsOpen(true);
  }

  if (loading) {
    return (
      <div className="cc-login-wrap">
        <div style={{ color: 'var(--dim)' }}>正在加载 CC-AGENT…</div>
      </div>
    );
  }

  if (!user) {
    return (
      <LoginPage
        bootstrapped={bootstrapped}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={(u) => {
          setBootstrapped(true);
          setUser(u);
          if (u.preferences?.theme) {
            setTheme(u.preferences.theme);
          }
          if (u.preferences?.themePreset) {
            setThemePreset(normalizeThemePreset(u.preferences.themePreset));
          }
        }}
      />
    );
  }

  const displayedPlanTask = planTask ? tasks.find((task) => task.id === planTask.id) ?? planTask : null;
  const selectedSession = unifiedSessions.find((item) => selectionMatchesSession(selection, item));
  const activeLifecycleSession = selectedSession
    ? { ...selectedSession, lifecyclePending: lifecycleOperations.has(selectedSession.key) }
    : null;
  const slowLifecycleLabels = new Set([...lifecycleOperations.values()].filter((op) => op.slow).map((op) => op.label));

  return (
    <TimelineHydrationContext.Provider value={taskDetail?.hydratedIds}>
      <SidebarLifecycleContext.Provider value={{
        operations: lifecycleOperations,
        batchPending: batchLifecycle,
        restoreAndPin: handleRestoreAndPin,
      }}>
      <AppShell
        sessionsReady={workspaceInit === 'ready'}
        sessionsError={workspaceError}
        onRetrySessions={refreshWorkspace}
        user={user}
        theme={theme}
        themePreset={themePreset}
        onToggleThemePreset={toggleThemePreset}
        onSelectThemePreset={selectThemePreset}
        wsSnapshot={wsSnapshot}
        hosts={hosts}
        projects={projects}
        unifiedSessions={unifiedSessions}
        quotas={quotas}
        worktreeProgressByTask={worktreeProgressByTask}
        sessionTpsByTaskId={sessionTpsByTaskId}
        pendingApprovalCount={pendingApprovals.length}
        selectedHostId={selectedHostId}
        selection={selection}
        syncing={syncing}
        sidebarCollapsed={sidebarCollapsed}
        onToggleSidebarCollapsed={handleToggleSidebar}
        onSelectHost={setSelectedHostId}
        onSelectSession={handleSelectSession}
        onFocusProject={(projectId) => {
          if (selection.kind === 'new') {
            updateSelection({ kind: 'new', projectId });
          }
        }}
        onTogglePin={handleTogglePin}
        onToggleSettle={handleToggleSettle}
        onRenameSession={handleRenameSession}
        onSnoozeSession={handleSnoozeSession}
        onBatchSettleCompleted={handleBatchSettleCompleted}
        onDropFilesOnSession={handleDropFilesOnSession}
        onRestartThread={(item) => handleRestartThread(item)}
        onDiscoverProjects={() => void handleDiscoverWorkspace()}
        onProjectCreated={(p) => setProjects((prev) => [p, ...prev.filter((x) => x.id !== p.id)])}
        onOpenAddProject={(hid) => openAddProjectModal(hid ?? selectedHostId, false)}
        onOpenNewTask={(pid) => openNewTaskModal(pid !== undefined ? pid : inheritedProjectId)}
        onOpenSettings={openSettingsModal}
        onOpenJumpPalette={(source) => {
          jumpFromSidebarRef.current = source === 'sidebar';
          setJumpMode('all');
          setJumpOpen(true);
        }}
        onOpenShortcutsHelp={() => setShortcutsHelpOpen(true)}
        onOpenSecondaryView={(v) => {
          if (v === 'automations') setAutomationsInitialTab('schedules');
          requestSecondaryView(v);
        }}
        onProbeWs={() => {
          const status = wsRef.current?.probeWithResult() ?? 'disconnected';
          if (status === 'started') {
            showToast('已发起 WS 即刻探活…', { tone: 'info' });
          } else if (status === 'already_probing') {
            showToast('探活正在进行中，请稍候…', { tone: 'info' });
          } else {
            showToast('当前连接未就绪，请点击「重连」或等待自动重连', { tone: 'warning' });
          }
        }}
        onProbeOrReconnect={() => wsRef.current?.forceReconnect()}
        onJumpToPendingApproval={() => {
          const first = pendingApprovals[0];
          if (first) {
            handleSelectSession({ kind: 'task', id: first.taskId });
          }
        }}
        onToggleTheme={toggleTheme}
        onLogout={handleLogout}
      >
        <ModelRefreshScopeContext.Provider value={modelRefreshScopes}>
        <WorkbenchPage
          user={user}
          onUserUpdated={setUser}
          onOpenPermissionSettings={() => openSettingsModal('hosts')}
          onAllowAndUpgradeFullAuto={handleAllowAndUpgradeFullAuto}
          selection={selection}
          detail={taskDetail}
          detailLoading={detailLoading}
          detailError={detailError}
          workspaceError={workspaceError}
          authExpiredNotice={authExpiredNotice}
          onRelogin={() => {
            setAuthExpiredNotice(false);
            setUser(null);
            hasAutoSelectedRef.current = false;
          }}
          hosts={hosts}
          projects={projects}
          tasks={tasks}
          externalSessions={externalSessions}
          modelCatalogs={modelCatalogs}
          modelChannels={modelChannels}
          modelsRefreshing={modelsRefreshing}
          quotas={quotas}
          customTitlesByKey={customTitlesByKey}
          droppedFilesRequest={pendingDroppedFiles}
          onConsumeDroppedFiles={handleConsumeDroppedFiles}
          workspaceCommandRequest={workspaceCommandReq}
          onConsumeWorkspaceCommand={handleConsumeWorkspaceCommand}
          onRenameSession={handleRenameSession}
          activeSessionItem={activeLifecycleSession}
          onTogglePinSession={handleTogglePin}
          onToggleSettleSession={handleToggleSettle}
          onSnoozeSession={handleSnoozeSession}
          worktreeProgressByTask={worktreeProgressByTask}
          onClearWorktreeProgress={(tid) =>
            setWorktreeProgressByTask((prev) => {
              const next = { ...prev };
              delete next[tid];
              return next;
            })
          }
          selectedHostId={selectedHostId}
          ws={wsClient}
          wsSnapshot={wsSnapshot}
          activeSessionTps={activeSessionTps}
          onForceReconnectWs={() => wsRef.current?.forceReconnect()}
          theme={theme}
          themePreset={themePreset}
          onSelectHost={setSelectedHostId}
          onRefreshModels={handleRefreshModels}
          onProbeChannelModels={handleProbeChannelModels}
          onOpenChannelSettings={() => openSettingsModal('models')}
          onSelectSession={handleSelectSession}
          onRefreshWorkspace={refreshWorkspace}
          onRefreshDetail={() => refreshTaskDetail(selectedTaskId)}
          onSyncTaskQueue={applyAuthoritativeQueueForTask}
          onPrependTaskHistory={handlePrependTaskHistory}
          onDecideApproval={handleDecideApproval}
          onRefreshApproval={refreshApprovalState}
          onTakeoverExternal={(ext, opts, onConfirmed) => handleTakeoverExternal(ext, false, opts, onConfirmed)}
          onTaskCreated={(t) => {
            setTasks((prev) => [t, ...prev.filter((x) => x.id !== t.id)]);
            handleSelectSession({ kind: 'task', id: t.id });
          }}
          onTaskCreatedInBackground={handleTasksCreatedInBackground}
          onOpenDiffReview={() => requestSecondaryView('diff')}
          onOpenPlanApproval={() => requestSecondaryView('plan')}
          onOpenTimeline={() => requestSecondaryView('timeline')}
          onOpenUsageAnalytics={() => requestSecondaryView('usage')}
          onOpenResidentFeedback={async (feedbackPrompt) => {
            try {
              const trimmed = feedbackPrompt?.trim();
              if (trimmed) {
                const res = await learningsApi.sendFeedback({
                  message: trimmed,
                  fromTaskId: selectedTaskId,
                });
                await refreshWorkspace();
                handleSelectSession({ kind: 'task', id: res.taskId });
                showToast(
                  res.delivery === 'queued'
                    ? '常驻反馈会话正忙，已自动排入待处理队列'
                    : '已将问题投递至常驻反馈与自进化会话，正在定位修复…',
                  { tone: 'success' },
                );
              } else {
                const ensured = await learningsApi.ensureResident();
                await refreshWorkspace();
                if (ensured.task?.id) {
                  handleSelectSession({ kind: 'task', id: ensured.task.id });
                } else {
                  showToast('未检测到 CC-AGENT 仓库项目，请先在宿主机登记 CC-AGENT 项目', {
                    tone: 'warning',
                  });
                }
              }
            } catch (err) {
              showToast(formatUiError(err, '打开常驻问题反馈会话失败'), { tone: 'error' });
            }
          }}
          onOpenNewTask={(pid) => openNewTaskModal(pid)}
          onOpenAddProject={(hid) => openAddProjectModal(hid ?? selectedHostId, false)}
          onOpenJumpPalette={() => {
            jumpFromSidebarRef.current = false;
            setJumpMode('all');
            setJumpOpen(true);
          }}
          onCollapseSidebarForInspector={() => {
            if (!sidebarCollapsed && window.innerWidth > 768 && window.innerWidth < 1260) {
              setSidebarCollapsed(true);
            }
          }}
        />
        </ModelRefreshScopeContext.Provider>
      </AppShell>

      {/* Independent Orca-style Settings Modal (⌘,) */}
      <SettingsModal
        open={settingsOpen}
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onClose={closeSettingsModal}
        closeRequestRef={settingsRequestCloseRef}
        user={user}
        hosts={hosts}
        quotas={quotas}
        projects={projects}
        modelCatalogs={modelCatalogs}
        modelChannels={modelChannels}
        modelsRefreshing={modelsRefreshing}
        wsSnapshot={wsSnapshot}
        theme={theme}
        themePreset={themePreset}
        onSelectThemePreset={selectThemePreset}
        onProbeWs={() => {
          const status = wsRef.current?.probeWithResult() ?? 'disconnected';
          if (status === 'started') {
            showToast('已发起 WS 即刻探活…', { tone: 'info' });
          } else if (status === 'already_probing') {
            showToast('探活正在进行中，请稍候…', { tone: 'info' });
          } else {
            showToast('当前连接未就绪，请点击「重连」或等待自动重连', { tone: 'warning' });
          }
        }}
        onForceReconnectWs={() => {
          wsRef.current?.forceReconnect();
          showToast('已重置退避并重新建立 WebSocket 连接');
        }}
        onRefreshHosts={refreshWorkspace}
        onRefreshModels={handleRefreshModels}
        onRefreshChannels={handleRefreshChannels}
        onProjectUpdated={(updated) =>
          setProjects((prev) =>
            prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)),
          )
        }
        onUserUpdated={setUser}
        onToggleTheme={toggleTheme}
        onOpenShortcutsHelp={() => setShortcutsHelpOpen(true)}
        onOpenSubscriptionBoard={() => {
          setSettingsOpen(false);
          requestSecondaryView('subscriptions');
        }}
        onLogout={handleLogout}
        onToast={showToast}
      />

      {/* Secondary Views Modal (Automations / Workflows / Subscriptions / Usage / Full Diff / Plan / Timeline) */}
      {secondaryView && (
        <div
          ref={secondaryBackdropRef}
          role="dialog"
          aria-modal="true"
          aria-label="二级视图"
          className="v3-modal-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) requestCloseSecondaryView();
          }}
        >
          <div ref={secondaryCardRef} className="v3-modal-card xl cc-sec-modal-card">
            <div className="v3-modal-head cc-sec-modal-head">
              <div className="cc-sec-tabs-scroll">
                {secondaryView === 'automations' ||
                secondaryView === 'workflows' ||
                secondaryView === 'subscriptions' ||
                secondaryView === 'usage' ? (
                  <div
                    ref={secondaryTabsRef}
                    className="v3-segmented cc-secondary-tabs cc-sec-tabs"
                    role="tablist"
                    aria-label="工作台视图"
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
                      const buttons = secondaryTabsRef.current
                        ? Array.from(
                            secondaryTabsRef.current.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
                          )
                        : [];
                      if (buttons.length === 0) return;
                      const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
                      if (idx < 0) return;
                      e.preventDefault();
                      const nextIdx =
                        e.key === 'Home'
                          ? 0
                          : e.key === 'End'
                            ? buttons.length - 1
                            : (idx + (e.key === 'ArrowRight' ? 1 : -1) + buttons.length) %
                              buttons.length;
                      buttons[nextIdx]?.focus();
                      buttons[nextIdx]?.click();
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'automations'}
                      tabIndex={secondaryView === 'automations' ? 0 : -1}
                      className={secondaryView === 'automations' ? 'active' : ''}
                      onClick={() => {
                        setAutomationsInitialTab('schedules');
                        requestSecondaryView('automations');
                      }}
                    >
                      定时自动化
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'workflows'}
                      tabIndex={secondaryView === 'workflows' ? 0 : -1}
                      className={secondaryView === 'workflows' ? 'active' : ''}
                      onClick={() => requestSecondaryView('workflows')}
                    >
                      工作流
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'subscriptions'}
                      tabIndex={secondaryView === 'subscriptions' ? 0 : -1}
                      className={secondaryView === 'subscriptions' ? 'active' : ''}
                      onClick={() => requestSecondaryView('subscriptions')}
                    >
                      订阅额度
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'usage'}
                      tabIndex={secondaryView === 'usage' ? 0 : -1}
                      className={secondaryView === 'usage' ? 'active' : ''}
                      onClick={() => requestSecondaryView('usage')}
                    >
                      用量统计
                    </button>
                  </div>
                ) : (
                  <strong className="cc-sec-modal-title">
                    {secondaryView === 'diff'
                      ? '完整 Diff 审查与 PR'
                      : secondaryView === 'plan'
                        ? '经理执行计划'
                        : '任务时间线与监督者'}
                  </strong>
                )}
              </div>
              <button
                type="button"
                className="v3-modal-close-btn cc-sec-close-btn"
                title="关闭 (Esc)"
                aria-label="关闭"
                disabled={secondaryBusy}
                onClick={requestCloseSecondaryView}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            <div className="v3-secondary-modal-body">
              {secondaryView === 'automations' ? (
                <AutomationsUsagePage
                  projects={projects}
                  hosts={hosts}
                  tasks={tasks}
                  quotas={quotas}
                  sessionTpsByTaskId={sessionTpsByTaskId}
                  modelChannels={modelChannels}
                  modelCatalogs={modelCatalogs}
                  initialTab={automationsInitialTab}
                  embeddedInSecondaryModal
                  onDirtyChange={setAutomationsHasUnsavedDraft}
                  onRefreshModels={handleRefreshModels}
                  onProbeChannelModels={handleProbeChannelModels}
                  onRefreshChannels={handleRefreshChannels}
                  onOpenTask={(tid) => {
                    handleSelectSession({ kind: 'task', id: tid });
                    requestCloseSecondaryView();
                  }}
                />
              ) : secondaryView === 'subscriptions' ? (
                <SubscriptionQuotaDashboard
                  embedded
                  hosts={hosts}
                  quotas={quotas}
                  modelChannels={modelChannels}
                  sessionTpsByTaskId={sessionTpsByTaskId}
                  selectedHostId={selectedHostId}
                  onOpenUsageAnalytics={() => requestSecondaryView('usage')}
                  onOpenQuotaSettings={() => {
                    requestCloseSecondaryView();
                    openSettingsModal('quotas');
                  }}
                  onToast={showToast}
                />
              ) : secondaryView === 'usage' ? (
                <UsageAnalyticsPage
                  projects={projects}
                  hosts={hosts}
                  modelChannels={modelChannels}
                  onOpenSubscriptionBoard={() => requestSecondaryView('subscriptions')}
                  onOpenTask={(tid) => {
                    handleSelectSession({ kind: 'task', id: tid });
                    requestCloseSecondaryView();
                  }}
                />
              ) : secondaryView === 'workflows' ? (
                <WorkflowPage
                  projects={projects}
                  hosts={hosts}
                  quotas={quotas}
                  modelCatalogs={modelCatalogs}
                  modelChannels={modelChannels}
                  modelsRefreshing={modelsRefreshing}
                  onRefreshModels={handleRefreshModels}
                  defaultProjectId={activePaletteProjectId}
                  onDirtyChange={setWorkflowsHasUnsavedDraft}
                  onOpenAddProject={(hid) => openAddProjectModal(hid ?? selectedHostId, false)}
                  onWorkflowStarted={(taskId, autoJump) => {
                    void refreshWorkspace();
                    if (autoJump) {
                      setWorkflowsHasUnsavedDraft(false);
                      handleSelectSession({ kind: 'task', id: taskId });
                      commitSecondaryView(null);
                    }
                  }}
                  onOpenTask={(tid) => {
                    setWorkflowsHasUnsavedDraft(false);
                    handleSelectSession({ kind: 'task', id: tid });
                    commitSecondaryView(null);
                  }}
                />
              ) : secondaryView === 'diff' && taskDetail ? (
                <DiffReviewView
                  task={taskDetail.task}
                  comments={taskDetail.comments}
                  onRefresh={() => refreshTaskDetail(selectedTaskId)}
                  onBack={() => commitSecondaryView(null)}
                  onUnsavedDraftChange={onSecondaryDraftChange}
                  onAttachToComposer={() => {
                    commitSecondaryView(null);
                    setWorkspaceCommandReq({ kind: 'attach_review_comments', seq: Date.now() });
                  }}
                />
              ) : secondaryView === 'plan' && displayedPlanTask ? (
                <>
                {queuedPlanRefresh?.taskId === displayedPlanTask.id && secondaryDirty && (
                  <Banner tone="amber">
                    {checkedPlanRefresh === queuedPlanRefresh ? '已读取服务端计划更新。' : '收到计划更新。'}
                    当前草稿已保留，可在计划页刷新并核对新版。
                  </Banner>
                )}
                <PlanApprovalPage
                  key={planRefreshCount}
                  task={displayedPlanTask}
                  hosts={hosts}
                  quotas={quotas}
                  modelCatalogs={modelCatalogs}
                  modelChannels={modelChannels}
                  discardPromptOpen={pendingSecondaryView !== null}
                  onDirtyChange={onSecondaryDraftChange}
                  onUnsavedDraftChange={onSecondaryDraftChange}
                  onBusyChange={onSecondaryBusyChange}
                  onWorkspaceSyncPendingChange={setPlanNotifyPending}
                  onBack={() => commitSecondaryView(null)}
                  onOpenSubtask={(subId) => {
                    if (secondaryGuardRef.current.busy) return;
                    commitSecondaryView(null);
                    handleSelectSession({ kind: 'task', id: subId });
                  }}
                  onPlanChanged={async (reads) => {
                    const results = await Promise.all(reads.map(async (read) => ({
                      read,
                      error: await (read === 'list' ? readWorkspace() : readTaskDetail(displayedPlanTask.id, true)),
                    })));
                    return results;
                  }}
                />
                </>
              ) : secondaryView === 'timeline' && taskDetail ? (
                <TaskTimelinePage
                  task={taskDetail.task}
                  onOpenSubtask={(subId) => {
                    handleSelectSession({ kind: 'task', id: subId });
                    requestCloseSecondaryView();
                  }}
                />
              ) : detailError ? (
                <div style={{ padding: 20 }}>
                  <Banner
                    tone="error"
                    action={
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => void refreshTaskDetail(selectedTaskId)}
                      >
                        重试加载
                      </Button>
                    }
                  >
                    {detailError}
                  </Banner>
                </div>
              ) : (
                <div style={{ padding: 28, textAlign: 'center', fontSize: 13, color: 'var(--dim)' }}>
                  正在加载任务详情，或当前未选中托管任务会话…
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        open={pendingSecondaryView !== null}
        title={secondaryView === 'diff' ? '放弃未保存的行内批注草稿？' : '放弃未保存的计划草稿？'}
        description={secondaryView === 'diff'
          ? '您在 Diff 审查页输入的行内批注尚未保存，关闭视图将丢弃当前未保存的草稿内容。'
          : '计划步骤、前置依赖或退回意见尚未保存，离开当前计划将丢弃这些修改。'}
        confirmLabel={pendingSecondaryView?.target ? '放弃草稿并切换' : '放弃草稿并关闭'}
        cancelLabel="继续编辑"
        danger
        busy={secondaryBusy}
        onCancel={() => setPendingSecondaryView(null)}
        onConfirm={() => {
          if (pendingSecondaryView) commitSecondaryView(pendingSecondaryView.target);
        }}
      />

      <ConfirmModal
        open={pendingAutomationsLeaveTarget !== null}
        title="放弃未保存的自优化草稿？"
        description="您在「CC-AGENT 自优化」中有尚未保存的 6 角色模型配置或驳回说明/反馈草稿，离开当前视图将会丢弃这些修改。"
        confirmLabel="放弃草稿并离开"
        cancelLabel="继续编辑"
        danger
        onCancel={() => setPendingAutomationsLeaveTarget(null)}
        onConfirm={() => {
          const target = pendingAutomationsLeaveTarget;
          setPendingAutomationsLeaveTarget(null);
          setAutomationsHasUnsavedDraft(false);
          commitSecondaryView(target === '__close__' ? null : target);
        }}
      />

      <ConfirmModal
        open={pendingWorkflowsLeaveTarget !== null}
        title="放弃未保存的工作流编排修改？"
        description="您在「工作流」中有尚未保存的步骤模型编排、团队角色或自定义流水线草稿，离开当前视图将会丢弃这些修改。"
        confirmLabel="放弃修改并离开"
        cancelLabel="继续编辑"
        danger
        onCancel={() => setPendingWorkflowsLeaveTarget(null)}
        onConfirm={() => {
          const target = pendingWorkflowsLeaveTarget;
          setPendingWorkflowsLeaveTarget(null);
          setWorkflowsHasUnsavedDraft(false);
          commitSecondaryView(target === '__close__' ? null : target);
        }}
      />

      <AddProjectModal
        open={addProjectOpen}
        hosts={hosts}
        projects={projects}
        defaultHostId={addProjectHostId ?? selectedHostId}
        openedFromNewSession={addProjectFromNewSession}
        onClose={() => {
          setAddProjectOpen(false);
          setAddProjectFromNewSession(false);
        }}
        onSelectHost={setSelectedHostId}
        onWorkspaceDiscovered={refreshWorkspace}
        onProjectAdded={(created, { openNewChat }) => {
          setProjects((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
          setSelectedHostId(created.hostId);
          if (addProjectFromNewSession) {
            setInjectedProjectSelection({
              projectId: created.id,
              hostId: created.hostId,
              seq: Date.now(),
            });
          } else if (openNewChat) {
            openNewTaskModal(created.id);
          }
          setAddProjectFromNewSession(false);
          showToast(
            created.alreadyExisted
              ? `项目「${created.name}」已在工作区，已为你选中`
              : `已新建项目「${created.name}」`,
          );
        }}
      />

      <NewTaskModal
        open={newTaskOpen}
        user={user}
        hosts={hosts}
        projects={projects}
        modelCatalogs={modelCatalogs}
        modelChannels={modelChannels}
        quotas={quotas}
        modelsRefreshing={modelsRefreshing}
        onRefreshModels={handleRefreshModels}
        onProbeChannelModels={handleProbeChannelModels}
        defaultHostId={selectedHostId}
        defaultProjectId={newTaskDefaultProjectId}
        injectedProjectSelection={injectedProjectSelection}
        onClose={() => {
          setNewTaskOpen(false);
          setNewTaskDefaultProjectId(null);
        }}
        onSelectHost={setSelectedHostId}
        onOpenAddProject={(hid) => openAddProjectModal(hid ?? selectedHostId, true)}
        onProjectCreated={(p) => setProjects((prev) => [p, ...prev.filter((x) => x.id !== p.id)])}
        onTaskCreated={(t) => {
          setTasks((prev) => [t, ...prev.filter((x) => x.id !== t.id)]);
          handleSelectSession({ kind: 'task', id: t.id });
        }}
      />

      {/* Global Command Overlays (layered above Settings / Secondary / NewTask modals) */}
      <JumpPaletteModal
        open={jumpOpen}
        initialMode={jumpMode}
        focusOnTouch={jumpFromSidebarRef.current}
        unifiedSessions={unifiedSessions}
        hosts={hosts}
        activeTaskId={selectedTaskId}
        activeProjectId={activePaletteProjectId}
        onClose={() => setJumpOpen(false)}
        onTransferFocus={() => {
          if (checkMobileDrawerMode()) setSidebarCollapsed(true);
        }}
        onSelectSession={handleSelectSession}
        onOpenWorkspaceFile={(path, line) => {
          setWorkspaceCommandReq({ kind: 'open_file', path, line, seq: Date.now() });
        }}
        onStartSessionWithPrompt={(initialPrompt) => {
          handleSelectSession({ kind: 'new', projectId: activePaletteProjectId });
          setWorkspaceCommandReq({
            kind: 'seed_new_prompt',
            prompt: initialPrompt,
            seq: Date.now(),
          });
        }}
        onOpenNewTask={() => openNewTaskModal(inheritedProjectId)}
        onOpenFeedbackModal={() => openFeedbackModal('submit')}
        onOpenResidentFeedback={() => {
          void learningsApi
            .ensureResident()
            .then(async (ensured) => {
              await refreshWorkspace();
              if (ensured.task?.id) {
                handleSelectSession({ kind: 'task', id: ensured.task.id });
              }
            })
            .catch((err) => {
              showToast(formatUiError(err, '打开常驻问题反馈会话失败'), { tone: 'error' });
            });
        }}
        onOpenAddProject={() => openAddProjectModal(selectedHostId, false)}
        onNewThreadInContext={startNewThreadInContext}
        onOpenSettings={() => openSettingsModal('models')}
        onOpenSecondaryView={(v) => {
          if (v === 'automations') setAutomationsInitialTab('schedules');
          requestSecondaryView(v);
        }}
        onToggleSidebar={handleToggleSidebar}
        onToggleInspector={() =>
          setWorkspaceCommandReq({ kind: 'toggle_inspector', seq: Date.now() })
        }
        onOpenDiffInspector={() =>
          setWorkspaceCommandReq({ kind: 'open_diff_inspector', seq: Date.now() })
        }
        onOpenTerminal={() => setWorkspaceCommandReq({ kind: 'open_terminal', seq: Date.now() })}
        onOpenShortcutsHelp={() => setShortcutsHelpOpen(true)}
        onSetTimelineMode={(mode) =>
          setWorkspaceCommandReq({ kind: 'timeline_mode', mode, seq: Date.now() })
        }
        onRefreshModelsAndQuotas={() => {
          void handleRefreshModels(selectedHostId);
          void quotasApi.refresh().then(() => refreshWorkspace()).catch(() => {});
          showToast('已触发宿主机模型与额度实时刷新');
        }}
        onToggleTheme={toggleTheme}
        themePreset={themePreset}
        onToggleThemePreset={toggleThemePreset}
        onSelectThemePreset={selectThemePreset}
      />

      <ShortcutsHelpModal
        open={shortcutsHelpOpen}
        onClose={() => setShortcutsHelpOpen(false)}
      />

      <ApprovalSheet
        approval={activeApproval}
        onClose={() => setActiveApprovalId((id) => (id === activeApprovalId ? null : id))}
        onDecide={handleSheetDecision}
        onRefreshApproval={refreshApprovalState}
        onAllowAndUpgradeFullAuto={handleSheetAllowAndUpgradeFullAuto}
        canUpgradeToFullAuto={
          activeApproval
            ? tasks.find((t) => t.id === activeApproval.taskId)?.permissionLevel !== 'full_auto'
            : false
        }
        onOpenFilePath={decidingApprovalId === activeApprovalId ? undefined : openApprovalFile}
      />

      {takeoverConflict && (
        <div
          ref={takeoverBackdropRef}
          role="dialog"
          aria-modal="true"
          aria-label="本地活跃写入冲突警告"
          className="v3-modal-backdrop v3-takeover-backdrop"
          style={{ zIndex: 155 }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !takeoverBusy) setTakeoverConflict(null);
          }}
        >
          <div
            ref={takeoverCardRef}
            className="v3-modal-card v3-security-surface"
            data-security-surface="true"
            style={{ maxWidth: 440, padding: 16, display: 'grid', gap: 12 }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <strong style={{ color: 'var(--amber)' }}>检测到本机终端正在活跃写入</strong>
              <button
                type="button"
                className="v3-modal-close-btn"
                aria-label="关闭冲突警告"
                disabled={takeoverBusy}
                onClick={() => setTakeoverConflict(null)}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            <div style={{ fontSize: 13, color: 'var(--text)' }}>
              本地会话「{takeoverConflict.ext.title}」正在被桌面 CLI 写入：{takeoverConflict.reason}
            </div>
            <div style={{ fontSize: 12, color: 'var(--dim)' }}>
              为避免双端并发写乱上下文，建议先停止桌面 CLI 再继续，或确认强制续聊。
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <Button type="button" size="sm" variant="ghost" disabled={takeoverBusy} onClick={() => setTakeoverConflict(null)}>
                取消
              </Button>
              <Button
                type="button"
                variant="danger"
                size="sm"
                disabled={takeoverBusy}
                onClick={() =>
                  void handleTakeoverExternal(
                    takeoverConflict.ext, true, takeoverConflict.opts, takeoverConflict.onConfirmed,
                  ).catch((error) => showToast(formatUiError(error, '续聊失败，请重试'), { tone: 'error' }))
                }
              >
                {takeoverBusy ? '唤醒中…' : '强制原地续聊'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Feedback Trigger & CC-AGENT Self-Optimization Feedback Drawer */}
      <FeedbackFloatingButton
        summary={feedbackSummary}
        hasUnreadResult={hasUnreadFeedbackResult}
        hidden={hasGlobalOverlay}
        isDharmaLight={isDharmaLightTheme(theme, themePreset)}
        onOpen={(tab) => openFeedbackModal(tab ?? 'submit')}
      />

      <FeedbackModal
        open={feedbackOpen}
        initialTab={feedbackInitialTab}
        highlightFeedbackId={feedbackHighlightId}
        feedbacks={feedbacks}
        summary={feedbackSummary}
        loadingList={feedbackLoading}
        listError={feedbackError}
        contextSnapshot={feedbackContextSnapshot}
        onClose={() => {
          setFeedbackOpen(false);
          setFeedbackHighlightId(null);
          markFeedbackSeen();
        }}
        onRefreshList={refreshFeedbackList}
        onFeedbackChanged={(item) => {
          setFeedbacks((prev) => {
            const exists = prev.some((x) => x.id === item.id);
            return exists
              ? prev.map((x) => (x.id === item.id ? item : x))
              : [item, ...prev];
          });
          setFeedbackServerSummary(null);
          markFeedbackSeen(item.updatedAt);
        }}
        onOpenSelfOptimizeConsole={() => {
          setAutomationsInitialTab('self_optimize');
          requestSecondaryView('automations');
        }}
        onOpenTask={(tid) => {
          handleSelectSession({ kind: 'task', id: tid });
        }}
        onToast={showToast}
      />

      {/* Right-side Remote Host Offline / Recovery Notifications */}
      <HostOfflineNotifications
        notifications={hostNotifications}
        onDismiss={handleDismissHostNotification}
        onOpenHostSettings={() => {
          setSettingsTab('hosts');
          setSettingsOpen(true);
        }}
      />

      {/* Queued Toned Undo / Action Toast Host */}
      {slowLifecycleLabels.size > 0 && (
        <div className="v3-toast cc-lifecycle-progress" role="status">
          <span className="v3-spinner cc-sidebar-lifecycle-spinner" aria-hidden="true" />
          <span>{slowLifecycleLabels.size === 1 ? `正在${slowLifecycleLabels.values().next().value}…` : '正在更新会话…'}</span>
        </div>
      )}
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
      </SidebarLifecycleContext.Provider>
    </TimelineHydrationContext.Provider>
  );
}
