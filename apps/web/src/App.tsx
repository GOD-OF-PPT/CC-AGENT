import type {
  ApprovalDecisionKind,
  HarnessKind,
  HostStatusEvent,
  ModelsReportPayload,
  PermissionLevel,
} from '@cc-agent/protocol';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { UsageAnalyticsPage } from './features/usage/UsageAnalyticsPage';
import { LoginPage } from './features/auth/LoginPage';
import { KanbanBoardPage } from './features/board/KanbanBoardPage';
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
import { WorkbenchPage, type WorkspaceCommandRequest } from './features/workbench/WorkbenchPage';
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
import { formatUiError } from './lib/uiError';
import { CHILD_DISMISSIBLE_POPOVER_SELECTOR, useModalFocus } from './lib/useModalFocus';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  useBackDismiss,
  useVisualViewport,
} from './lib/mobileTouch';

type SecondaryModalView =
  | 'board'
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

function mergeRefreshedTaskDetail(
  prev: TaskDetailResponse | null,
  fresh: TaskDetailResponse,
): TaskDetailResponse {
  if (!prev || prev.task.id !== fresh.task.id) return fresh;

  let mergedEvents = fresh.events;
  let preservedOlderPrefix = false;
  if (fresh.events.length > 0 && prev.events.length > 0) {
    const freshIds = new Set(fresh.events.map((e) => e.id));
    const overlapIdx = prev.events.findIndex((e) => freshIds.has(e.id));
    if (overlapIdx > 0) {
      mergedEvents = [...prev.events.slice(0, overlapIdx), ...fresh.events];
      preservedOlderPrefix = true;
    }
  }

  const prevPag = prev.eventsPagination;
  const freshPag = fresh.eventsPagination;
  let mergedPagination = freshPag;
  if (preservedOlderPrefix && prevPag) {
    mergedPagination = {
      ...prevPag,
      totalEvents: Math.max(prevPag.totalEvents, freshPag?.totalEvents ?? mergedEvents.length),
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
    events: mergedEvents,
    ...(mergedPagination ? { eventsPagination: mergedPagination } : {}),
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
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [selection, setSelection] = useState<WorkbenchSelection>({ kind: 'new', projectId: null });
  const [taskDetail, setTaskDetail] = useState<TaskDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  // Keep the last usable list on refresh. Only the first snapshot owns the loading / retry UI.
  const [workspaceInit, setWorkspaceInit] = useState<'loading' | 'ready' | { error: string }>('loading');
  const workspaceError = typeof workspaceInit === 'object' ? workspaceInit.error : null;
  const [authExpiredNotice, setAuthExpiredNotice] = useState(false);
  const [activeApproval, setActiveApproval] = useState<ApprovalItem | null>(null);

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
  const [jumpOpen, setJumpOpen] = useState(false);
  const [jumpMode, setJumpMode] = useState<JumpPaletteMode>('all');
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
  const [diffHasUnsavedDraft, setDiffHasUnsavedDraft] = useState(false);
  const [confirmDiscardDiffCloseOpen, setConfirmDiscardDiffCloseOpen] = useState(false);
  const [planHasUnsavedDraft, setPlanHasUnsavedDraft] = useState(false);
  const [confirmDiscardPlanCloseOpen, setConfirmDiscardPlanCloseOpen] = useState(false);
  const [automationsHasUnsavedDraft, setAutomationsHasUnsavedDraft] = useState(false);
  const [pendingAutomationsLeaveTarget, setPendingAutomationsLeaveTarget] = useState<
    SecondaryModalView | '__close__' | null
  >(null);
  const [workflowsHasUnsavedDraft, setWorkflowsHasUnsavedDraft] = useState(false);
  const [pendingWorkflowsLeaveTarget, setPendingWorkflowsLeaveTarget] = useState<
    SecondaryModalView | '__close__' | null
  >(null);
  const secondaryBackdropRef = useRef<HTMLDivElement | null>(null);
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
  const taskDetailRef = useRef<TaskDetailResponse | null>(null);
  taskDetailRef.current = taskDetail;
  const taskDetailCacheRef = useRef<Map<string, TaskDetailResponse>>(new Map());
  const pendingTaskLifecycleRef = useRef<Map<string, 'active' | 'settled'>>(new Map());
  const pendingExtLifecycleRef = useRef<Map<string, 'active' | 'settled'>>(new Map());
  const queueSyncByTaskRef = useRef<Map<string, QueueSyncRecord>>(new Map());
  const checkpointEpochByTaskRef = useRef<Map<string, number>>(new Map());
  const lastSeenPosSeqBySessionRef = useRef<Map<string, number>>(new Map());
  const inFlightDetailRef = useRef<{ id: string; promise: Promise<void>; pending: boolean } | null>(null);
  const trailingDetailTimerRef = useRef<number | null>(null);
  const trailingDetailTargetRef = useRef<{ taskId: string; fireAt: number } | null>(null);
  const workspaceRefreshTimerRef = useRef<number | null>(null);
  const externalRefreshTimerRef = useRef<number | null>(null);

  const cacheTaskDetail = useCallback((next: TaskDetailResponse) => {
    const cache = taskDetailCacheRef.current;
    cache.delete(next.task.id);
    cache.set(next.task.id, next);
    if (cache.size > 16) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey) cache.delete(oldestKey);
    }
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
        const updated = attachQueueRevision({ ...prev, queueItems: nextItems }, nextRev);
        cacheTaskDetail(updated);
        return updated;
      });
      return true;
    },
    [cacheTaskDetail, setQueueSyncRecord],
  );

  const updateSelection = useCallback((next: WorkbenchSelection) => {
    selectionRef.current = next;
    selectedTaskIdRef.current = next.kind === 'task' ? next.id : null;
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

  const requestCloseSecondaryView = useCallback(() => {
    if (secondaryView === 'diff' && diffHasUnsavedDraft) {
      setConfirmDiscardDiffCloseOpen(true);
      return;
    }
    if (secondaryView === 'plan' && planHasUnsavedDraft) {
      setConfirmDiscardPlanCloseOpen(true);
      return;
    }
    if (secondaryView === 'automations' && automationsHasUnsavedDraft) {
      setPendingAutomationsLeaveTarget('__close__');
      return;
    }
    if (secondaryView === 'workflows' && workflowsHasUnsavedDraft) {
      setPendingWorkflowsLeaveTarget('__close__');
      return;
    }
    setSecondaryView(null);
  }, [
    secondaryView,
    diffHasUnsavedDraft,
    planHasUnsavedDraft,
    automationsHasUnsavedDraft,
    workflowsHasUnsavedDraft,
  ]);

  const requestSwitchSecondaryView = useCallback(
    (next: SecondaryModalView) => {
      if (secondaryView === 'automations' && next !== 'automations' && automationsHasUnsavedDraft) {
        setPendingAutomationsLeaveTarget(next);
        return;
      }
      if (secondaryView === 'workflows' && next !== 'workflows' && workflowsHasUnsavedDraft) {
        setPendingWorkflowsLeaveTarget(next);
        return;
      }
      setSecondaryView(next);
    },
    [secondaryView, automationsHasUnsavedDraft, workflowsHasUnsavedDraft],
  );

  useEffect(() => {
    if (secondaryView !== 'diff') {
      setDiffHasUnsavedDraft(false);
      setConfirmDiscardDiffCloseOpen(false);
    }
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
        setJumpMode('all');
        setJumpOpen((v) => !v);
      } else if (mod && e.shiftKey && !e.altKey && key === 'p') {
        if (hasSecurityDialog) return;
        e.preventDefault();
        setJumpMode('commands');
        setJumpOpen(true);
      } else if (mod && !e.shiftKey && !e.altKey && key === 'p') {
        if (hasSecurityDialog) return;
        e.preventDefault();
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
        setSettingsOpen((v) => !v);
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

  const refreshWorkspace = useCallback(async () => {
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
      setWorkspaceInit('ready');
      setAuthExpiredNotice(false);
      const mergedTasks =
        pendingTaskLifecycleRef.current.size > 0
          ? tRes.items.map((t) => {
              const override = pendingTaskLifecycleRef.current.get(t.id);
              return override ? { ...t, lifecycleState: override } : t;
            })
          : tRes.items;
      const mergedExts =
        pendingExtLifecycleRef.current.size > 0
          ? extRes.items.map((ext) => {
              const override = pendingExtLifecycleRef.current.get(ext.id);
              return override ? { ...ext, lifecycleState: override } : ext;
            })
          : extRes.items;
      setHosts(hRes.items);
      setProjects(pRes.items);
      setTasks(mergedTasks);
      setApprovals(aRes.items);
      setExternalSessions(mergedExts);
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
    } catch (err) {
      // Never tear down healthy WS on transient HTTP error, but surface initial load failure clearly
      const error = formatUiError(err, '工作区初始化数据加载失败，请检查网络后重试');
      setWorkspaceInit((prev) => prev === 'ready' ? prev : { error });
    }
  }, [updateSelection]);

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
      void externalApi
        .list()
        .then((res) =>
          setExternalSessions(
            pendingExtLifecycleRef.current.size > 0
              ? res.items.map((ext) => {
                  const override = pendingExtLifecycleRef.current.get(ext.id);
                  return override ? { ...ext, lifecycleState: override } : ext;
                })
              : res.items,
          ),
        )
        .catch(() => {});
    }, delayMs);
  }, []);

  const refreshTaskDetail = useCallback(async (id: string | null) => {
    if (trailingDetailTimerRef.current !== null) {
      window.clearTimeout(trailingDetailTimerRef.current);
      trailingDetailTimerRef.current = null;
      trailingDetailTargetRef.current = null;
    }
    if (!id) {
      inFlightDetailRef.current = null;
      setTaskDetail(null);
      setDetailLoading(false);
      return;
    }
    if (inFlightDetailRef.current?.id === id) {
      inFlightDetailRef.current.pending = true;
      return inFlightDetailRef.current.promise;
    }

    if (!taskDetailCacheRef.current.has(id)) {
      setDetailLoading(true);
    }

    const entry: { id: string; promise: Promise<void>; pending: boolean } = {
      id,
      pending: false,
      promise: Promise.resolve(),
    };
    const reqQueueEpoch = queueSyncByTaskRef.current.get(id)?.epoch ?? 0;
    const reqCpEpoch = checkpointEpochByTaskRef.current.get(id) ?? 0;
    entry.promise = (async () => {
      try {
        const rawDetail = await tasksApi.detail(id);
        const pendingLc = pendingTaskLifecycleRef.current.get(id);
        const d = pendingLc
          ? { ...rawDetail, task: { ...rawDetail.task, lifecycleState: pendingLc } }
          : rawDetail;
        const existing =
          taskDetailRef.current?.task.id === id
            ? taskDetailRef.current
            : (taskDetailCacheRef.current.get(id) ?? null);
        const merged = mergeRefreshedTaskDetail(existing, d);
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
        const reconciled: TaskDetailResponse = attachQueueRevision(
          {
            ...merged,
            queueItems: queueRecon.items,
            ...(cpChangedDuringFetch && existing?.task.id === id && Array.isArray(existing.checkpoints)
              ? { checkpoints: existing.checkpoints }
              : {}),
          },
          queueRecon.revision,
        );
        for (const evItem of reconciled.events) {
          if (evItem.seq > 0) {
            const seqKey = `${id}::${evItem.sessionId ?? ''}`;
            const prevMax = lastSeenPosSeqBySessionRef.current.get(seqKey) ?? 0;
            if (evItem.seq > prevMax) {
              lastSeenPosSeqBySessionRef.current.set(seqKey, evItem.seq);
            }
          }
        }
        cacheTaskDetail(reconciled);
        if (selectedTaskIdRef.current === id) {
          setTaskDetail(reconciled);
          setDetailError(null);
        }
      } catch (err) {
        if (selectedTaskIdRef.current === id) {
          const msg = formatUiError(err, '加载会话详情失败，请稍后重试');
          if (!taskDetailCacheRef.current.has(id)) {
            setDetailError(msg);
          } else {
            showToast(`会话最新状态同步失败：${msg}`, { tone: 'warning' });
          }
        }
      } finally {
        if (selectedTaskIdRef.current === id) {
          setDetailLoading(false);
        }
        if (inFlightDetailRef.current === entry) {
          inFlightDetailRef.current = null;
        }
        if (entry.pending && selectedTaskIdRef.current === id) {
          const fireAt = Date.now() + 220;
          trailingDetailTargetRef.current = { taskId: id, fireAt };
          trailingDetailTimerRef.current = window.setTimeout(() => {
            trailingDetailTimerRef.current = null;
            trailingDetailTargetRef.current = null;
            if (selectedTaskIdRef.current === id) {
              void refreshTaskDetailRef.current(id);
            }
          }, 220);
        }
      }
    })();
    inFlightDetailRef.current = entry;
    return entry.promise;
  }, [cacheTaskDetail, setQueueSyncRecord, showToast]);

  const handlePrependTaskHistory = useCallback(
    (taskId: string, page: TaskHistoryPageResponse) => {
      const apply = (prev: TaskDetailResponse | null): TaskDetailResponse | null => {
        if (!prev || prev.task.id !== taskId) return prev;
        if (page.kind === 'events') {
          const existingIds = new Set(prev.events.map((e) => e.id));
          const uniqueOlder = page.events.filter((e) => !existingIds.has(e.id));
          const nextDetail: TaskDetailResponse = {
            ...prev,
            events: uniqueOlder.length > 0 ? [...uniqueOlder, ...prev.events] : prev.events,
            eventsPagination: {
              hasMore: page.hasMore,
              nextCursor: page.nextCursor,
              totalEvents: Math.max(page.totalEvents, prev.eventsPagination?.totalEvents ?? 0),
              historyTruncatedByHost: page.historyTruncatedByHost,
            },
          };
          cacheTaskDetail(nextDetail);
          return nextDetail;
        }
        const nextDetail: TaskDetailResponse = {
          ...prev,
          eventsPagination: {
            hasMore: page.hasMore,
            nextCursor: page.nextCursor,
            totalEvents: prev.eventsPagination?.totalEvents ?? prev.events.length,
            historyTruncatedByHost: page.historyTruncatedByHost,
          },
        };
        cacheTaskDetail(nextDetail);
        return nextDetail;
      };
      setTaskDetail((prev) => apply(prev));
    },
    [cacheTaskDetail],
  );

  const scheduleDetailRefresh = useCallback((id: string, delayMs = 600) => {
    const nextFireAt = Date.now() + delayMs;
    const existing = trailingDetailTargetRef.current;
    if (trailingDetailTimerRef.current !== null) {
      if (existing && existing.taskId === id && existing.fireAt <= nextFireAt) {
        return;
      }
      window.clearTimeout(trailingDetailTimerRef.current);
      trailingDetailTimerRef.current = null;
      trailingDetailTargetRef.current = null;
    }
    trailingDetailTargetRef.current = { taskId: id, fireAt: nextFireAt };
    trailingDetailTimerRef.current = window.setTimeout(() => {
      trailingDetailTimerRef.current = null;
      trailingDetailTargetRef.current = null;
      if (selectedTaskIdRef.current === id) {
        void refreshTaskDetailRef.current(id);
      }
    }, delayMs);
  }, []);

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
          harness?: TaskItem['harness'];
          channelId?: string | null;
          model?: string;
          effort?: string;
          watchdogEnabled?: boolean;
          goal?: TaskItem['goal'];
          stagedSwitch?: TaskItem['stagedSwitch'];
          preparedHandoff?: TaskItem['preparedHandoff'];
        };
        const hasGoalField = Object.prototype.hasOwnProperty.call(p, 'goal');
        const hasStagedSwitchField = Object.prototype.hasOwnProperty.call(p, 'stagedSwitch');
        const hasPreparedHandoffField = Object.prototype.hasOwnProperty.call(p, 'preparedHandoff');
        const hasChannelIdField = Object.prototype.hasOwnProperty.call(p, 'channelId');
        if (
          p.taskId &&
          (typeof p.title === 'string' ||
            typeof p.description === 'string' ||
            typeof p.status === 'string' ||
            typeof p.harness === 'string' ||
            hasChannelIdField ||
            typeof p.model === 'string' ||
            typeof p.effort === 'string' ||
            typeof p.watchdogEnabled === 'boolean' ||
            hasGoalField ||
            hasStagedSwitchField ||
            hasPreparedHandoffField)
        ) {
          const patchTask = (t: TaskItem): TaskItem => ({
            ...t,
            ...(typeof p.title === 'string' ? { title: p.title } : {}),
            ...(typeof p.description === 'string' ? { description: p.description } : {}),
            ...(typeof p.status === 'string' ? { status: p.status } : {}),
            ...(typeof p.harness === 'string' ? { harness: p.harness } : {}),
            ...(hasChannelIdField ? { channelId: p.channelId ?? null } : {}),
            ...(typeof p.model === 'string' ? { model: p.model } : {}),
            ...(typeof p.effort === 'string' ? { effort: p.effort } : {}),
            ...(typeof p.watchdogEnabled === 'boolean' ? { watchdogEnabled: p.watchdogEnabled } : {}),
            ...(hasGoalField ? { goal: p.goal ?? null } : {}),
            ...(hasStagedSwitchField ? { stagedSwitch: p.stagedSwitch ?? null } : {}),
            ...(hasPreparedHandoffField ? { preparedHandoff: p.preparedHandoff ?? null } : {}),
          });
          setTasks((prev) => prev.map((t) => (t.id === p.taskId ? patchTask(t) : t)));
          setTaskDetail((prev) =>
            prev && prev.task.id === p.taskId
              ? {
                  ...prev,
                  task: patchTask(prev.task),
                }
              : prev,
          );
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
        const p = (frame.payload ?? {}) as { taskId?: string };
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
            const updated = { ...prev, checkpoints: upsertCp(prev.checkpoints) };
            cacheTaskDetail(updated);
            return updated;
          });
        }
      }
      if (frame.type === 'host.event' && frame.payload) {
        const ev = frame.payload as {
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
        if (ev.taskId && ev.taskId === selectedTaskIdRef.current) {
          const curDetail = taskDetailRef.current;
          if (curDetail && curDetail.task.id === ev.taskId && typeof ev.seq === 'number' && ev.eventType) {
            const seqVal = ev.seq;
            const eventType = ev.eventType;
            const payloadObj = ev.payload ?? {};
            const createdAt = ev.ts ?? new Date().toISOString();
            const sessionId = ev.sessionId ?? null;
            let seqGapDetected = false;
            if (seqVal > 0) {
              const seqKey = `${ev.taskId}::${sessionId ?? ''}`;
              let prevMaxPosSeq = lastSeenPosSeqBySessionRef.current.get(seqKey) ?? 0;
              for (const x of curDetail.events) {
                if (x.seq > 0 && (!sessionId || !x.sessionId || x.sessionId === sessionId)) {
                  if (x.seq > prevMaxPosSeq) prevMaxPosSeq = x.seq;
                }
              }
              if (prevMaxPosSeq > 0 && seqVal > prevMaxPosSeq + 1) {
                seqGapDetected = true;
              }
              if (seqVal > prevMaxPosSeq) {
                lastSeenPosSeqBySessionRef.current.set(seqKey, seqVal);
              }
            }
            setTaskDetail((prev) => {
              if (!prev || prev.task.id !== ev.taskId) return prev;
              if (prev.events.some((x) => x.seq === seqVal)) return prev;
              if (seqVal > 0) {
                let maxPosSeq = 0;
                for (const x of prev.events) {
                  if (x.seq > 0 && (!sessionId || !x.sessionId || x.sessionId === sessionId)) {
                    if (x.seq > maxPosSeq) maxPosSeq = x.seq;
                  }
                }
                if (seqVal <= maxPosSeq) return prev;
              }
              const nextEv = {
                id: `ws_${seqVal}`,
                seq: seqVal,
                sessionId,
                eventType,
                payload: payloadObj,
                createdAt,
              };
              const nextEvents = [...prev.events, nextEv];
              // Keep contiguous trailing positive host seqs in monotonic seq order
              if (seqVal > 0) {
                let tailStart = nextEvents.length - 1;
                while (tailStart > 0 && nextEvents[tailStart - 1].seq > 0) {
                  tailStart--;
                }
                if (nextEvents.length - tailStart > 1) {
                  const tail = nextEvents.slice(tailStart).sort((a, b) => a.seq - b.seq);
                  nextEvents.splice(tailStart, tail.length, ...tail);
                }
              }
              const updatedDetail = { ...prev, events: nextEvents };
              cacheTaskDetail(updatedDetail);
              return updatedDetail;
            });
            if (isLifecycleEvent) {
              void refreshTaskDetailRef.current(ev.taskId);
            } else if (seqGapDetected) {
              scheduleDetailRefresh(ev.taskId, 1500);
            }
          } else {
            void refreshTaskDetailRef.current(ev.taskId);
          }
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
    applyAuthoritativeQueueForTask,
  ]);

  useEffect(() => {
    if (user && selectedTaskId) {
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
          setTasks((prev) => prev.map((t) => (t.id === updated.id ? { ...t, ...updated } : t)));
        })
        .catch(() => {});
    }
  }, []);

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
      setSecondaryView('subscriptions');
    };
    window.addEventListener('cc-agent:open-subscriptions', onOpenSubscriptions);
    return () => window.removeEventListener('cc-agent:open-subscriptions', onOpenSubscriptions);
  }, []);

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
        setSecondaryView('subscriptions');
        urlDirty = true;
      } else if (dl.view === 'usage') {
        setSecondaryView('usage');
        urlDirty = true;
      } else if (dl.view === 'quotas') {
        openSettingsModal('quotas');
        urlDirty = true;
      }
    }
    if (dl.approvalId && !dl.approvalConsumed && approvals.length > 0) {
      const hit = approvals.find((a) => a.id === dl.approvalId);
      dl.approvalConsumed = true;
      if (hit) setActiveApproval(hit);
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
  }, [user, approvals, handleSelectSession, openFeedbackModal]);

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
          verticalScrollSelectors: ['.v3-secondary-modal-body', '.cc-kanban-col', '.cc-review-tree'],
          horizontalScrollSelectors: ['.cc-kanban-grid', '.cc-diff-table', '.cc-secondary-tabs', 'pre'],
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
          showToast(`渠道探测失败：${rep.error || '未知错误'}`);
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : '渠道探测失败');
      }
    },
    [modelChannels, hosts, selectedHostId, handleRefreshChannels, showToast],
  );

  const handleRefreshModels = useCallback(
    async (hostId?: string | null, harness?: HarnessKind) => {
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
        showToast(err instanceof Error ? `刷新模型目录失败：${err.message}` : '刷新模型目录失败');
      } finally {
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

  function handleTogglePin(item: UnifiedSessionItem) {
    const prevPinned = item.pinned;
    const nextPinned = !prevPinned;
    if (item.kind === 'task') {
      const apply = (val: boolean) => {
        setTasks((prev) =>
          prev.map((t) =>
            t.id === item.id ? { ...t, pinnedAt: val ? new Date().toISOString() : null } : t,
          ),
        );
        void tasksApi.updateLifecycle(item.id, { pinned: val }).catch((err) => {
          setTasks((prev) =>
            prev.map((t) =>
              t.id === item.id ? { ...t, pinnedAt: val ? null : new Date().toISOString() } : t,
            ),
          );
          showToast(`置顶状态同步失败，已恢复原状态：${formatUiError(err)}`, { tone: 'error' });
        });
      };
      apply(nextPinned);
      showToast(nextPinned ? `已置顶「${item.title}」` : `已取消置顶「${item.title}」`, () =>
        apply(prevPinned),
      );
    } else {
      const applyLocal = (val: boolean) => {
        setLocalPinnedKeys((prev) => {
          const next = val
            ? [item.key, ...prev.filter((k) => k !== item.key)]
            : prev.filter((k) => k !== item.key);
          try {
            localStorage.setItem('cc_pinned_sessions', JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        });
      };
      applyLocal(nextPinned);
      showToast(nextPinned ? `已置顶「${item.title}」` : `已取消置顶「${item.title}」`, () =>
        applyLocal(prevPinned),
      );
    }
  }

  const pickNextActiveSelection = useCallback(
    (
      excludedKeys: ReadonlySet<string>,
      preferredProjectId: string | null,
      preferredHostId: string | null,
    ): WorkbenchSelection => {
      const remainingActive = unifiedSessions.filter(
        (s) => !excludedKeys.has(s.key) && s.lifecycleState !== 'settled',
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
    [unifiedSessions, inheritedProjectId],
  );

  function handleToggleSettle(item: UnifiedSessionItem) {
    const prevState = item.lifecycleState;
    const nextState: 'active' | 'settled' = prevState === 'settled' ? 'active' : 'settled';
    const wasSelected =
      (selection.kind === 'task' && item.kind === 'task' && selection.id === item.id) ||
      (selection.kind === 'external' && item.kind === 'external' && selection.id === item.id);
    const prevSelection = selection;

    if (item.kind === 'task') {
      const applyTaskState = (val: 'active' | 'settled') => {
        setTasks((prev) => prev.map((t) => (t.id === item.id ? { ...t, lifecycleState: val } : t)));
        setTaskDetail((prev) =>
          prev && prev.task.id === item.id
            ? { ...prev, task: { ...prev.task, lifecycleState: val } }
            : prev,
        );
        const cached = taskDetailCacheRef.current.get(item.id);
        if (cached) {
          taskDetailCacheRef.current.set(item.id, {
            ...cached,
            task: { ...cached.task, lifecycleState: val },
          });
        }
      };
      const apply = (val: 'active' | 'settled') => {
        pendingTaskLifecycleRef.current.set(item.id, val);
        applyTaskState(val);
        void tasksApi
          .updateLifecycle(item.id, { lifecycleState: val })
          .then(() => {
            if (pendingTaskLifecycleRef.current.get(item.id) === val) {
              pendingTaskLifecycleRef.current.delete(item.id);
            }
          })
          .catch(() => {
            if (pendingTaskLifecycleRef.current.get(item.id) === val) {
              pendingTaskLifecycleRef.current.delete(item.id);
              applyTaskState(val === 'settled' ? 'active' : 'settled');
              showToast('归档状态同步失败，请检查网络连接');
            }
          });
      };
      apply(nextState);
      if (nextState === 'settled' && wasSelected) {
        handleSelectSession(
          pickNextActiveSelection(new Set([item.key]), item.projectId, item.hostId),
        );
      }
      showToast(
        nextState === 'settled' ? `已归档「${item.title}」` : `已恢复「${item.title}」到活跃列表`,
        () => {
          apply(prevState);
          if (nextState === 'settled' && wasSelected) {
            handleSelectSession(prevSelection);
          }
        },
      );
    } else {
      const applyLocal = (val: 'active' | 'settled') => {
        pendingExtLifecycleRef.current.set(item.id, val);
        setExternalSessions((prev) =>
          prev.map((ext) => (ext.id === item.id ? { ...ext, lifecycleState: val } : ext)),
        );
        setLocalSettledKeys((prev) => {
          const next =
            val === 'settled'
              ? [item.key, ...prev.filter((k) => k !== item.key)]
              : prev.filter((k) => k !== item.key);
          try {
            localStorage.setItem('cc_settled_ext_v3', JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        });
        void externalApi
          .updateLifecycle(item.id, { lifecycleState: val })
          .then(() => {
            if (pendingExtLifecycleRef.current.get(item.id) === val) {
              pendingExtLifecycleRef.current.delete(item.id);
            }
          })
          .catch((err) => {
            if (pendingExtLifecycleRef.current.get(item.id) === val) {
              pendingExtLifecycleRef.current.delete(item.id);
              const rollback: 'active' | 'settled' = val === 'settled' ? 'active' : 'settled';
              setExternalSessions((prev) =>
                prev.map((ext) => (ext.id === item.id ? { ...ext, lifecycleState: rollback } : ext)),
              );
              setLocalSettledKeys((prev) =>
                rollback === 'settled'
                  ? [item.key, ...prev.filter((k) => k !== item.key)]
                  : prev.filter((k) => k !== item.key),
              );
              showToast(`外部会话归档同步失败，已回滚：${formatUiError(err)}`, { tone: 'error' });
            }
          });
      };
      applyLocal(nextState);
      if (nextState === 'settled' && wasSelected) {
        handleSelectSession(
          pickNextActiveSelection(new Set([item.key]), item.projectId, item.hostId),
        );
      }
      showToast(
        nextState === 'settled' ? `已归档「${item.title}」` : `已恢复「${item.title}」到活跃列表`,
        () => {
          applyLocal(prevState);
          if (nextState === 'settled' && wasSelected) {
            handleSelectSession(prevSelection);
          }
        },
      );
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

  const handleBatchSettleCompleted = useCallback(
    (items: UnifiedSessionItem[]) => {
      const eligibleItems = items.filter((i) => !i.isResident);
      if (eligibleItems.length === 0) return;
      const taskIds = eligibleItems.filter((i) => i.kind === 'task').map((i) => i.id);
      const extItems = eligibleItems.filter((i) => i.kind === 'external');
      const extKeys = extItems.map((i) => i.key);
      const extIds = extItems.map((i) => i.id);
      const settledKeySet = new Set(eligibleItems.map((i) => i.key));
      const wasCurrentIncluded =
        (selection.kind === 'task' && settledKeySet.has(`task:${selection.id}`)) ||
        (selection.kind === 'external' && settledKeySet.has(`ext:${selection.id}`));
      const prevSelection = selection;

      const apply = (state: 'active' | 'settled') => {
        if (taskIds.length > 0) {
          const idSet = new Set(taskIds);
          for (const id of taskIds) {
            pendingTaskLifecycleRef.current.set(id, state);
          }
          setTasks((prev) =>
            prev.map((t) => (idSet.has(t.id) ? { ...t, lifecycleState: state } : t)),
          );
          setTaskDetail((prev) =>
            prev && idSet.has(prev.task.id)
              ? { ...prev, task: { ...prev.task, lifecycleState: state } }
              : prev,
          );
          void Promise.allSettled(
            taskIds.map((id) =>
              tasksApi.updateLifecycle(id, { lifecycleState: state }).finally(() => {
                if (pendingTaskLifecycleRef.current.get(id) === state) {
                  pendingTaskLifecycleRef.current.delete(id);
                }
              }),
            ),
          ).then((results) => {
            const failedIds = taskIds.filter((_, idx) => results[idx]?.status === 'rejected');
            if (failedIds.length > 0) {
              const failSet = new Set(failedIds);
              const rollback: 'active' | 'settled' = state === 'settled' ? 'active' : 'settled';
              setTasks((prev) =>
                prev.map((t) => (failSet.has(t.id) ? { ...t, lifecycleState: rollback } : t)),
              );
              showToast(`批量归档中有 ${failedIds.length}/${taskIds.length} 个托管任务同步失败，已回滚`, {
                tone: 'error',
              });
            }
          });
        }
        if (extKeys.length > 0) {
          const keySet = new Set(extKeys);
          const extIdSet = new Set(extIds);
          for (const id of extIds) {
            pendingExtLifecycleRef.current.set(id, state);
          }
          setExternalSessions((prev) =>
            prev.map((ext) => (extIdSet.has(ext.id) ? { ...ext, lifecycleState: state } : ext)),
          );
          setLocalSettledKeys((prev) => {
            const next =
              state === 'settled'
                ? [...extKeys, ...prev.filter((k) => !keySet.has(k))]
                : prev.filter((k) => !keySet.has(k));
            try {
              localStorage.setItem('cc_settled_ext_v3', JSON.stringify(next));
            } catch {
              // ignore
            }
            return next;
          });
          void Promise.allSettled(
            extIds.map((id) =>
              externalApi.updateLifecycle(id, { lifecycleState: state }).finally(() => {
                if (pendingExtLifecycleRef.current.get(id) === state) {
                  pendingExtLifecycleRef.current.delete(id);
                }
              }),
            ),
          ).then((results) => {
            const failedExts = extItems.filter((_, idx) => results[idx]?.status === 'rejected');
            if (failedExts.length > 0) {
              const failIds = new Set(failedExts.map((x) => x.id));
              const failKeys = new Set(failedExts.map((x) => x.key));
              const rollback: 'active' | 'settled' = state === 'settled' ? 'active' : 'settled';
              setExternalSessions((prev) =>
                prev.map((ext) => (failIds.has(ext.id) ? { ...ext, lifecycleState: rollback } : ext)),
              );
              setLocalSettledKeys((prev) =>
                rollback === 'settled'
                  ? [...failKeys, ...prev.filter((k) => !failKeys.has(k))]
                  : prev.filter((k) => !failKeys.has(k)),
              );
              showToast(`批量归档中有 ${failedExts.length}/${extIds.length} 个本地会话同步失败，已回滚`, {
                tone: 'error',
              });
            }
          });
        }
      };
      apply('settled');
      if (wasCurrentIncluded) {
        handleSelectSession(
          pickNextActiveSelection(settledKeySet, inheritedProjectId, selectedHostId),
        );
      }
      showToast(`已清理 ${eligibleItems.length} 个已完成会话到已结案`, () => {
        apply('active');
        if (wasCurrentIncluded) {
          handleSelectSession(prevSelection);
        }
      });
    },
    [
      selection,
      handleSelectSession,
      pickNextActiveSelection,
      inheritedProjectId,
      selectedHostId,
      showToast,
    ],
  );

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

  async function handleDecideApproval(id: string, decision: ApprovalDecisionKind, note?: string) {
    try {
      await approvalsApi.decide(id, decision, note);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await refreshWorkspace();
        if (selectedTaskIdRef.current) await refreshTaskDetail(selectedTaskIdRef.current);
      }
      throw error;
    }
    await refreshWorkspace();
    if (selectedTaskIdRef.current) await refreshTaskDetail(selectedTaskIdRef.current);
  }

  async function handleAllowAndUpgradeFullAuto(ap: ApprovalItem) {
    const prevPerm =
      tasks.find((t) => t.id === ap.taskId)?.permissionLevel ?? 'auto_in_worktree';
    // Step 1: Switch session permission to `full_auto` FIRST so `session.set_permission` lands on Host
    // before the currently paused command resumes—and if this fails, the approval remains pending (no 409 on retry).
    await tasksApi.updateSettings(ap.taskId, { permissionLevel: 'full_auto' });
    try {
      await approvalsApi.decide(ap.id, 'allow_once');
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await refreshWorkspace();
        if (selectedTaskIdRef.current) await refreshTaskDetail(selectedTaskIdRef.current);
        return;
      }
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
    await refreshWorkspace();
    if (selectedTaskIdRef.current) await refreshTaskDetail(selectedTaskIdRef.current);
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
      setSecondaryView(null);
      setJumpOpen(false);
      setShortcutsHelpOpen(false);
      setAuthExpiredNotice(false);
      setUser(null);
      setWorkspaceInit('loading');
      setHosts([]);
      setTasks([]);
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

  const pendingApprovals = approvals.filter((a) => a.status === 'pending');

  return (
    <>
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
        onOpenJumpPalette={() => {
          setJumpMode('all');
          setJumpOpen(true);
        }}
        onOpenShortcutsHelp={() => setShortcutsHelpOpen(true)}
        onOpenSecondaryView={(v) => {
          if (v === 'automations') setAutomationsInitialTab('schedules');
          setSecondaryView(v);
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
          activeSessionItem={
            selection.kind === 'new'
              ? null
              : unifiedSessions.find(
                  (s) => s.kind === selection.kind && s.id === selection.id,
                ) ?? null
          }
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
          onTakeoverExternal={(ext, opts, onConfirmed) => handleTakeoverExternal(ext, false, opts, onConfirmed)}
          onTaskCreated={(t) => {
            setTasks((prev) => [t, ...prev.filter((x) => x.id !== t.id)]);
            handleSelectSession({ kind: 'task', id: t.id });
          }}
          onTaskCreatedInBackground={handleTasksCreatedInBackground}
          onOpenDiffReview={() => setSecondaryView('diff')}
          onOpenPlanApproval={() => setSecondaryView('plan')}
          onOpenTimeline={() => setSecondaryView('timeline')}
          onOpenUsageAnalytics={() => setSecondaryView('usage')}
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
            setJumpMode('all');
            setJumpOpen(true);
          }}
          onCollapseSidebarForInspector={() => {
            if (!sidebarCollapsed && window.innerWidth > 768 && window.innerWidth < 1260) {
              setSidebarCollapsed(true);
            }
          }}
        />
      </AppShell>

      {/* Independent Orca-style Settings Modal (⌘,) */}
      <SettingsModal
        open={settingsOpen}
        tab={settingsTab}
        onTabChange={setSettingsTab}
        onClose={() => setSettingsOpen(false)}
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
          setSecondaryView('subscriptions');
        }}
        onLogout={handleLogout}
        onToast={showToast}
      />

      {/* Secondary Views Modal (Kanban Board / Automations / Workflows / Full Diff / Plan / Timeline) */}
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
          <div ref={secondaryCardRef} className={`v3-modal-card xl${secondaryView === 'board' ? ' is-board-view' : ''}`}>
            <div className="v3-modal-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flex: '1 1 0%', minWidth: 0, overflowX: 'auto' }}>
                {secondaryView === 'board' ||
                secondaryView === 'automations' ||
                secondaryView === 'workflows' ||
                secondaryView === 'subscriptions' ||
                secondaryView === 'usage' ? (
                  <div className="v3-segmented cc-secondary-tabs" role="tablist" aria-label="工作台视图">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'board'}
                      className={secondaryView === 'board' ? 'active' : ''}
                      onClick={() => requestSwitchSecondaryView('board')}
                    >
                      任务看板
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'automations'}
                      className={secondaryView === 'automations' ? 'active' : ''}
                      onClick={() => {
                        setAutomationsInitialTab('schedules');
                        requestSwitchSecondaryView('automations');
                      }}
                    >
                      定时自动化
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'workflows'}
                      className={secondaryView === 'workflows' ? 'active' : ''}
                      onClick={() => requestSwitchSecondaryView('workflows')}
                    >
                      工作流
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'subscriptions'}
                      className={secondaryView === 'subscriptions' ? 'active' : ''}
                      onClick={() => requestSwitchSecondaryView('subscriptions')}
                    >
                      订阅额度
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={secondaryView === 'usage'}
                      className={secondaryView === 'usage' ? 'active' : ''}
                      onClick={() => requestSwitchSecondaryView('usage')}
                    >
                      用量统计
                    </button>
                  </div>
                ) : (
                  <strong style={{ fontSize: 13.5, color: 'var(--ink)' }}>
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
                className="v3-modal-close-btn"
                title="关闭 (Esc)"
                aria-label="关闭"
                onClick={requestCloseSecondaryView}
              >
                <CloseIcon size={15} />
              </button>
            </div>
            <div className="v3-secondary-modal-body">
              {secondaryView === 'board' ? (
                <KanbanBoardPage
                  hosts={hosts}
                  projects={projects}
                  tasks={tasks}
                  unifiedSessions={unifiedSessions}
                  onOpenTask={(tid) => {
                    handleSelectSession({ kind: 'task', id: tid });
                    setSecondaryView(null);
                  }}
                  onOpenExternal={(extId) => {
                    handleSelectSession({ kind: 'external', id: extId });
                    setSecondaryView(null);
                  }}
                  onOpenNewTask={() => {
                    setSecondaryView(null);
                    openNewTaskModal(null);
                  }}
                />
              ) : secondaryView === 'automations' ? (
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
                    setSecondaryView(null);
                  }}
                />
              ) : secondaryView === 'subscriptions' ? (
                <SubscriptionQuotaDashboard
                  hosts={hosts}
                  quotas={quotas}
                  modelChannels={modelChannels}
                  sessionTpsByTaskId={sessionTpsByTaskId}
                  selectedHostId={selectedHostId}
                  onOpenUsageAnalytics={() => setSecondaryView('usage')}
                  onOpenQuotaSettings={() => {
                    setSecondaryView(null);
                    openSettingsModal('quotas');
                  }}
                  onToast={showToast}
                />
              ) : secondaryView === 'usage' ? (
                <UsageAnalyticsPage
                  projects={projects}
                  hosts={hosts}
                  modelChannels={modelChannels}
                  onOpenSubscriptionBoard={() => setSecondaryView('subscriptions')}
                  onOpenTask={(tid) => {
                    handleSelectSession({ kind: 'task', id: tid });
                    setSecondaryView(null);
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
                      setSecondaryView(null);
                    }
                  }}
                  onOpenTask={(tid) => {
                    setWorkflowsHasUnsavedDraft(false);
                    handleSelectSession({ kind: 'task', id: tid });
                    setSecondaryView(null);
                  }}
                />
              ) : secondaryView === 'diff' && taskDetail ? (
                <DiffReviewView
                  task={taskDetail.task}
                  comments={taskDetail.comments}
                  onRefresh={() => refreshTaskDetail(selectedTaskId)}
                  onBack={() => {
                    setDiffHasUnsavedDraft(false);
                    setSecondaryView(null);
                  }}
                  onUnsavedDraftChange={setDiffHasUnsavedDraft}
                  onAttachToComposer={() => {
                    setDiffHasUnsavedDraft(false);
                    setSecondaryView(null);
                    setWorkspaceCommandReq({ kind: 'attach_review_comments', seq: Date.now() });
                  }}
                />
              ) : secondaryView === 'plan' && taskDetail ? (
                <PlanApprovalPage
                  task={taskDetail.task}
                  hosts={hosts}
                  quotas={quotas}
                  modelCatalogs={modelCatalogs}
                  modelChannels={modelChannels}
                  onDirtyChange={setPlanHasUnsavedDraft}
                  onOpenSubtask={(subId) => {
                    setPlanHasUnsavedDraft(false);
                    handleSelectSession({ kind: 'task', id: subId });
                    setSecondaryView(null);
                  }}
                  onPlanChanged={async () => {
                    await refreshWorkspace();
                    await refreshTaskDetail(selectedTaskId);
                  }}
                />
              ) : secondaryView === 'timeline' && taskDetail ? (
                <TaskTimelinePage
                  task={taskDetail.task}
                  onOpenSubtask={(subId) => {
                    handleSelectSession({ kind: 'task', id: subId });
                    setSecondaryView(null);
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
        open={confirmDiscardDiffCloseOpen}
        title="放弃未保存的行内批注草稿？"
        description="您在 Diff 审查页输入的行内批注尚未保存，关闭视图将丢弃当前未保存的草稿内容。"
        confirmLabel="放弃草稿并关闭"
        cancelLabel="继续编辑"
        danger
        onCancel={() => setConfirmDiscardDiffCloseOpen(false)}
        onConfirm={() => {
          setConfirmDiscardDiffCloseOpen(false);
          setDiffHasUnsavedDraft(false);
          setSecondaryView(null);
        }}
      />

      <ConfirmModal
        open={confirmDiscardPlanCloseOpen}
        title="放弃未保存的经理执行计划修改？"
        description="您在「经理执行计划」中调整了步骤订阅、模型或退回意见但尚未保存，关闭视图将丢弃这些未保存修改。"
        confirmLabel="放弃修改并关闭"
        cancelLabel="继续编辑"
        danger
        onCancel={() => setConfirmDiscardPlanCloseOpen(false)}
        onConfirm={() => {
          setConfirmDiscardPlanCloseOpen(false);
          setPlanHasUnsavedDraft(false);
          setSecondaryView(null);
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
          setSecondaryView(target === '__close__' ? null : target);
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
          setSecondaryView(target === '__close__' ? null : target);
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
        unifiedSessions={unifiedSessions}
        activeTaskId={selectedTaskId}
        activeProjectId={activePaletteProjectId}
        onClose={() => setJumpOpen(false)}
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
          setSecondaryView(v);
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
        onClose={() => setActiveApproval(null)}
        onDecide={handleDecideApproval}
        onAllowAndUpgradeFullAuto={handleAllowAndUpgradeFullAuto}
        canUpgradeToFullAuto={
          activeApproval
            ? tasks.find((t) => t.id === activeApproval.taskId)?.permissionLevel !== 'full_auto'
            : false
        }
        onOpenFilePath={(filePath, line) => {
          setActiveApproval(null);
          setWorkspaceCommandReq({ kind: 'open_file', path: filePath, line, seq: Date.now() });
        }}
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
          setSecondaryView('automations');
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
      <ToastHost toasts={toasts} onDismiss={dismissToast} />
    </>
  );
}
