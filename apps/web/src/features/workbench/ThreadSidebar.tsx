import type { HarnessKind } from '@cc-agent/protocol';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ActivityIcon,
  AlertCircleIcon,
  ArrowRightIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  CommandIcon,
  CopyIcon,
  EditPenIcon,
  FolderIcon,
  InfoIcon,
  LayersIcon,
  MoreHorizontalIcon,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  ReplyIcon,
  ShieldAlertIcon,
} from '../../components/ui/icons';
import { HarnessBadge, HarnessGlyph } from '../../components/ui/IconFirst';
import { Button, DisabledHint } from '../../components/ui/primitives';
import { hasActiveConfirmArm, useKeyedConfirmArm } from '../../components/ui/ConfirmArm';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  copyTextToClipboard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { formatUiError } from '../../lib/uiError';
import { isTopmostModalContainer, useModalFocus } from '../../lib/useModalFocus';
import {
  projectsApi,
  type HostItem,
  type ProjectItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import { formatTpsNumber, type ModelTpsSnapshot } from '../../lib/modelTps';
import {
  countSessionsByHarness,
  formatFullTimestamp,
  formatSessionCountBadge,
  formatShortTime,
  INDEFINITE_SNOOZE,
  nestChildSessions,
  normalizeComparePath,
  partitionLifecycleBuckets,
  SIDEBAR_HARNESS_OPTIONS,
  type NestedSessionNode,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from './sessionGrouping';

export interface ThreadSidebarProps {
  sessionsReady?: boolean;
  sessionsError?: string | null;
  onRetrySessions?: () => Promise<void>;
  collapsed: boolean;
  width?: number;
  onWidthChange?: (nextWidth: number) => void;
  onCollapse?: () => void;
  hosts: HostItem[];
  currentHost: HostItem | null;
  hostFilterId?: string | null;
  onChangeHostFilter?: (hostId: string | null) => void;
  projects: ProjectItem[];
  unifiedSessions: UnifiedSessionItem[];
  worktreeProgressByTask?: Record<string, WorktreeSetupProgressItem>;
  sessionTpsByTaskId?: Record<string, ModelTpsSnapshot>;
  selection: WorkbenchSelection;
  syncing?: boolean;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onTogglePin: (item: UnifiedSessionItem) => void;
  onToggleSettle: (item: UnifiedSessionItem) => void | Promise<boolean>;
  onRenameSession?: (item: UnifiedSessionItem, nextTitle: string) => void;
  onSnoozeSession?: (item: UnifiedSessionItem, untilMs: number | null) => void;
  onBatchSettleCompleted?: (items: UnifiedSessionItem[]) => void;
  onDropFilesOnSession?: (item: UnifiedSessionItem, files: File[]) => void;
  onRestartThread?: (item: UnifiedSessionItem) => void | Promise<void>;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenAddProject?: (hostId?: string | null) => void;
  onOpenNewTask?: (projectId?: string | null) => void;
  onOpenJumpPalette?: () => void;
  onCloseMobileDrawer?: () => void;
  headerSlot?: ReactNode;
  toolsSlot?: ReactNode;
  footerSlot?: ReactNode;
}

// Resolve the lifecycle override once so the marker, byline and accessible name agree.
const sessionStates = {
  waiting_approval: { label: '待审批', icon: 'approval', tone: 'ask' },
  plan_review: { label: '计划待确认', icon: 'approval', tone: 'ask' },
  review: { label: '待审查', icon: 'review', tone: 'live' },
  running: { label: '运行中', icon: 'running', tone: 'live' },
  failed: { label: '失败', icon: 'failure', tone: 'alert' },
  queued: { label: '排队中', icon: 'pending', tone: 'soft' },
  offline: { label: '离线排队', icon: 'pending', tone: 'ask' },
  cancelled: { label: '已取消', icon: 'cancelled', tone: 'soft' },
  snoozed: { label: '已延后', icon: 'pending', tone: 'soft' },
  completed: { label: '已完成', icon: 'ok', tone: 'soft' },
  settled: { label: '已结案', icon: 'settled', tone: 'soft' },
  external: { label: '本地续聊', icon: 'local', tone: 'soft' },
} as const;

function sessionState(item: UnifiedSessionItem, snoozed: boolean) {
  if (item.lifecycleState === 'settled') return 'settled';
  switch (item.status) {
    case 'waiting_approval':
    case 'plan_review':
    case 'review':
    case 'failed':
    case 'cancelled':
      return item.status;
  }
  if (snoozed) return 'snoozed';
  if (item.status === 'running' || item.activeWriting) return 'running';
  if (item.task?.queuedOffline) return 'offline';
  return item.status;
}

const sessionGlyphs = {
  ok: <path d="m4 12 5 5L20 6" />,
  review: <><path d="M2 12q10-16 20 0-10 16-20 0z" /><circle cx="12" cy="12" r="3" /></>,
  approval: <path d="M12 2 20 5v6c0 5-5 9-8 11-4-2-8-6-8-11V5Z M12 7v5m0 3v.2" />,
  failure: <><circle cx="12" cy="12" r="9" /><path d="M12 7.5v5m0 3v.1" /></>,
  pending: <><circle cx="12" cy="12" r="8.5" /><path d="M12 7v5l3 2" /></>,
  running: (
    <>
      <circle cx="12" cy="12" r="8.4" opacity=".22" />
      <path strokeWidth="2.5" d="M12 3.6a8.4 8.4 0 1 1-7.5 12" />
    </>
  ),
  branch: (
    <>
      <path d="M6 3v12m12-7c0 6-12 3-12 8" />
      <circle cx="6" cy="18" r="3" />
      <circle cx="18" cy="5" r="3" />
    </>
  ),
  local: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
  cancelled: <><circle cx="12" cy="12" r="8.5" /><path d="M6 6l12 12" /></>,
  settled: <path d="M3 4h18v4H3zM5 8v12h14V8m-10 5h6" />,
};

function SessionGlyph({ name }: { name: keyof typeof sessionGlyphs }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {sessionGlyphs[name]}
    </svg>
  );
}

const SIDEBAR_MODE_STORAGE_KEY = 'cc_sidebar_mode_v1';
const SIDEBAR_COLLAPSED_SECTIONS_STORAGE_KEY = 'cc_sidebar_collapsed_sections_v1';
const DEFAULT_COLLAPSED_SECTIONS: Readonly<Record<string, boolean>> = {
  settled: true,
  snoozed: true,
};
const THREAD_DRAG_MIME = 'application/x-cc-thread-key';

export const RESIDENT_LIFECYCLE_REASON = '常驻自进化会话需持续接收反馈，不能归档或取消置顶。';

export const SidebarLifecycleContext = createContext<{
  operations: ReadonlyMap<string, { slow: boolean }>;
  batchPending: boolean;
  restoreAndPin?: (item: UnifiedSessionItem) => void;
}>({ operations: new Map(), batchPending: false });

export function canBatchSettleSession(item: UnifiedSessionItem, nowMs = Date.now()) {
  return item.lifecycleState === 'active' && !item.isResident && !item.pinned && !item.activeWriting
    && (item.status === 'completed' || item.status === 'review')
    && (item.snoozedUntil == null || (item.snoozedUntil !== INDEFINITE_SNOOZE && item.snoozedUntil <= nowMs));
}

export function residentLifecycleControls(
  item: (UnifiedSessionItem & { lifecyclePending?: boolean }) | null,
  pending = item?.lifecyclePending,
) {
  const blocked = {
    disabled: true,
    title: RESIDENT_LIFECYCLE_REASON,
    style: { cursor: 'not-allowed', color: 'var(--dim)' },
  };
  return {
    pin: item?.isResident && item.pinned ? blocked : pending ? { disabled: true } : undefined,
    settle: item?.isResident && item.lifecycleState !== 'settled' ? blocked : pending ? { disabled: true } : undefined,
  };
}

export function ResidentLifecycleHint() {
  return (
    <div
      style={{
        color: 'var(--ink)',
        fontSize: 12,
        lineHeight: 1.5,
        padding: '6px 8px',
        whiteSpace: 'normal',
        overflowWrap: 'anywhere',
      }}
    >
      {RESIDENT_LIFECYCLE_REASON}
    </div>
  );
}

function isProtectedDrop(item: UnifiedSessionItem, shelf: 'pinned' | 'active' | 'settled') {
  return item.isResident && item.lifecycleState !== 'settled' &&
    (shelf === 'settled' || (shelf === 'active' && item.pinned));
}

function loadSavedSidebarMode(): 'lifecycle' | 'project' {
  try {
    return localStorage.getItem(SIDEBAR_MODE_STORAGE_KEY) === 'project' ? 'project' : 'lifecycle';
  } catch {
    return 'lifecycle';
  }
}

function loadSavedCollapsedSections(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SIDEBAR_COLLAPSED_SECTIONS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_COLLAPSED_SECTIONS };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_COLLAPSED_SECTIONS };
    }
    const out: Record<string, boolean> = { ...DEFAULT_COLLAPSED_SECTIONS };
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v;
    }
    return out;
  } catch {
    return { ...DEFAULT_COLLAPSED_SECTIONS };
  }
}

function isSessionSnoozed(item: UnifiedSessionItem, nowMs: number): boolean {
  return (
    item.snoozedUntil != null &&
    (item.snoozedUntil === INDEFINITE_SNOOZE || item.snoozedUntil > nowMs)
  );
}

const SNOOZE_PRESET_OPTIONS: ReadonlyArray<{
  id: '1h' | 'morning' | 'indefinite';
  menuLabel: string;
  sheetLabel: string;
  resolveUntilMs: () => number;
}> = [
  {
    id: '1h',
    menuLabel: '延后 1 小时',
    sheetLabel: '延后 1 小时',
    resolveUntilMs: () => Date.now() + 60 * 60 * 1000,
  },
  {
    id: 'morning',
    menuLabel: '明天 09:00',
    sheetLabel: '延后至明天 09:00',
    resolveUntilMs: () => nextMorning9AmMs(),
  },
  {
    id: 'indefinite',
    menuLabel: '无限期延后',
    sheetLabel: '无限期延后',
    resolveUntilMs: () => INDEFINITE_SNOOZE,
  },
];

export function isInboxAttentionSession(item: UnifiedSessionItem): boolean {
  if (item.lifecycleState === 'settled') return false;
  return (
    item.status === 'waiting_approval' ||
    item.status === 'plan_review' ||
    item.status === 'failed' ||
    item.status === 'review' ||
    Boolean(item.unread)
  );
}

function nextMorning9AmMs(): number {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

export function ThreadSidebar({
  sessionsReady = true,
  sessionsError,
  onRetrySessions,
  collapsed,
  width,
  onWidthChange,
  onCollapse,
  hosts,
  currentHost,
  hostFilterId = null,
  onChangeHostFilter,
  projects,
  unifiedSessions,
  worktreeProgressByTask = {},
  sessionTpsByTaskId,
  selection,
  syncing = false,
  onSelectSession,
  onFocusProject,
  onTogglePin,
  onToggleSettle,
  onRenameSession,
  onSnoozeSession,
  onBatchSettleCompleted,
  onDropFilesOnSession,
  onRestartThread,
  onDiscoverProjects,
  onProjectCreated,
  onOpenAddProject,
  onOpenNewTask,
  onOpenJumpPalette,
  onCloseMobileDrawer,
  headerSlot,
  toolsSlot,
  footerSlot,
}: ThreadSidebarProps) {
  const [mode, setModeState] = useState<'lifecycle' | 'project'>(loadSavedSidebarMode);
  const setMode = (next: 'lifecycle' | 'project') => {
    setModeState(next);
    try {
      localStorage.setItem(SIDEBAR_MODE_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  };
  const [query, setQuery] = useState('');
  const [harnessFilter, setHarnessFilter] = useState<HarnessKind | null>(null);
  const [inboxOnly, setInboxOnly] = useState(false);
  const [menuPosition, setCtxMenu] = useState<{ key: string; x: number; y: number } | null>(null);
  const menuItem = menuPosition && unifiedSessions.find((s) => s.key === menuPosition.key);
  const ctxMenu = menuItem && menuPosition ? { ...menuPosition, item: menuItem } : null;
  const [draggingThreadKey, setDraggingThreadKey] = useState<string | null>(null);
  const [dropZoneHover, setDropZoneHover] = useState<'pinned' | 'active' | 'settled' | null>(null);
  const sidebarAsideRef = useRef<HTMLElement | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);
  const ctxTriggerRef = useRef<HTMLElement | null>(null);
  const snoozeMenuRef = useRef<HTMLDivElement | null>(null);
  const snoozeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const onCloseMobileDrawerRef = useRef(onCloseMobileDrawer);
  onCloseMobileDrawerRef.current = onCloseMobileDrawer;
  const [retrying, setRetrying] = useState(false);
  const [showFilterRows, setShowFilterRows] = useState(false);
  const filterTriggerRef = useRef<HTMLButtonElement>(null);
  const controlsId = useId();
  function switchGrouping(next: 'project' | 'lifecycle') {
    setMode(next);
    closeFilters();
  }

  function closeFilters() {
    setShowFilterRows(false);
    filterTriggerRef.current?.focus({ preventScroll: true });
  }
  useBackDismiss(showFilterRows && !collapsed, closeFilters, 'session-filters');
  useEffect(() => {
    if (collapsed) setShowFilterRows(false);
  }, [collapsed]);
  const drawerSwipeRef = useRef<{ x: number; y: number; active: boolean } | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>(
    loadSavedCollapsedSections,
  );
  const [expandedChildren, setExpandedChildren] = useState<Record<string, boolean>>({});
  const [sectionVisibleLimit, setSectionVisibleLimit] = useState<Record<string, number>>({});
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameSkipBlurRef = useRef(false);
  const [expandedActionsKey, setExpandedActionsKey] = useState<string | null>(null);
  const [snoozeMenuKey, setSnoozeMenuKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [showAddProj, setShowAddProj] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjPath, setNewProjPath] = useState('');
  const [addProjBusy, setAddProjBusy] = useState(false);
  const [addProjError, setAddProjError] = useState<string | null>(null);
  const [pressureOpen, setPressureOpen] = useState(false);
  const [pressureDismissedUntil, setPressureDismissedUntil] = useState(0);
  const [snoozeMenuPos, setSnoozeMenuPos] = useState<{ left: number; top: number; openUp: boolean } | null>(null);
  const [actionSheetKey, setActionSheetKey] = useState<string | null>(null);
  const actionSheetItem = actionSheetKey ? unifiedSessions.find((s) => s.key === actionSheetKey) ?? null : null;
  const [restartingKey, setRestartingKey] = useState<string | null>(null);
  const restartingRef = useRef(new Set<string>());
  const [sidebarFeedback, setSidebarFeedback] = useState<{ text: string; tone: 'info' | 'error' } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const actionSheetBackdropRef = useRef<HTMLDivElement | null>(null);
  const actionSheetPanelRef = useRef<HTMLDivElement | null>(null);
  const pressureBackdropRef = useRef<HTMLDivElement | null>(null);
  const pressureCardRef = useRef<HTMLDivElement | null>(null);
  const rowLongPressTimerRef = useRef<number | null>(null);
  const rowLongPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const rowLongPressFiredRef = useRef(false);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const isMobileTouch = useIsMobileTouch(860);
  const closeRowActions = useCallback(() => {
    setExpandedActionsKey(null);
    setSnoozeMenuKey(null);
    setSnoozeMenuPos(null);
  }, []);

  useEffect(() => {
    if (collapsed || isMobileTouch) closeRowActions();
  }, [collapsed, isMobileTouch, closeRowActions]);
  const batchSettleConfirm = useKeyedConfirmArm(3500);
  const { operations, batchPending, restoreAndPin } = useContext(SidebarLifecycleContext);
  const [openProjectPath, setOpenProjectPath] = useState<string | null>(null);

  function flashSidebarFeedback(text: string, tone: 'info' | 'error' = 'info') {
    setSidebarFeedback({ text, tone });
    if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => {
      setSidebarFeedback(null);
      feedbackTimerRef.current = null;
    }, tone === 'error' ? 4000 : 2200);
  }

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      if (feedbackTimerRef.current !== null) window.clearTimeout(feedbackTimerRef.current);
    };
  }, []);

  useBackDismiss(Boolean(actionSheetItem), () => setActionSheetKey(null), 'thread-action-sheet');

  useModalFocus({
    open: Boolean(actionSheetItem),
    containerRef: actionSheetPanelRef,
    onClose: () => setActionSheetKey(null),
  });

  useEffect(() => {
    if (!pressureOpen) return;
    const detach = pressureBackdropRef.current
      ? attachBackdropTouchLock(pressureBackdropRef.current)
      : undefined;
    return () => {
      detach?.();
    };
  }, [pressureOpen]);

  useEffect(() => {
    if (!actionSheetItem) return;
    const cleanups: Array<() => void> = [];
    if (actionSheetBackdropRef.current) {
      cleanups.push(attachBackdropTouchLock(actionSheetBackdropRef.current));
    }
    if (actionSheetPanelRef.current) {
      cleanups.push(
        attachTouchScrollGuard(actionSheetPanelRef.current, { allowSelfVerticalScroll: true }),
      );
    }
    return () => {
      for (const fn of cleanups) fn();
    };
  }, [actionSheetItem?.key]);

  useEffect(() => {
    return () => {
      if (rowLongPressTimerRef.current) window.clearTimeout(rowLongPressTimerRef.current);
    };
  }, []);

  function cancelRowLongPress() {
    rowLongPressOriginRef.current = null;
    if (rowLongPressTimerRef.current) {
      window.clearTimeout(rowLongPressTimerRef.current);
      rowLongPressTimerRef.current = null;
    }
  }

  function startRowLongPress(e: ReactTouchEvent, item: UnifiedSessionItem) {
    if (isFinePointerDevice()) return;
    cancelRowLongPress();
    rowLongPressFiredRef.current = false;
    const t = e.touches[0];
    rowLongPressOriginRef.current = t ? { x: t.clientX, y: t.clientY } : null;
    rowLongPressTimerRef.current = window.setTimeout(() => {
      rowLongPressTimerRef.current = null;
      rowLongPressFiredRef.current = true;
      try {
        navigator.vibrate?.(10);
      } catch {
        // ignore
      }
      setActionSheetKey(item.key);
    }, 480);
  }

  function moveRowLongPress(e: ReactTouchEvent) {
    if (!rowLongPressTimerRef.current || !rowLongPressOriginRef.current) return;
    const t = e.touches[0];
    if (!t) return;
    if (
      Math.hypot(
        t.clientX - rowLongPressOriginRef.current.x,
        t.clientY - rowLongPressOriginRef.current.y,
      ) > 10
    ) {
      cancelRowLongPress();
    }
  }

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  function handlePopupMenuKeyDown(
    e: ReactKeyboardEvent<HTMLDivElement>,
    menuEl: HTMLDivElement | null,
    onClose: () => void,
    restoreFocusEl?: HTMLElement | null,
  ) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      onClose();
      restoreFocusEl?.focus();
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
    if (!menuEl) return;
    const items = Array.from(
      menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
    );
    if (items.length === 0) return;
    e.preventDefault();
    const curIdx = items.findIndex((el) => el === document.activeElement);
    let nextIdx = 0;
    if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = items.length - 1;
    } else if (e.key === 'ArrowDown') {
      nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
    } else {
      nextIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1;
    }
    items[nextIdx]?.focus();
  }

  // Native left-swipe-to-close + touch scroll containment on mobile drawer (order guarantees swipe & long-press cancel run before stopPropagation)
  useEffect(() => {
    const el = sidebarAsideRef.current;
    if (!el || !isMobileTouch || collapsed) {
      drawerSwipeRef.current = null;
      return;
    }

    const onTouchStart = (e: TouchEvent) => {
      if (!e.touches) {
        drawerSwipeRef.current = null;
        e.stopImmediatePropagation();
        return;
      }
      if (e.touches.length !== 1) {
        drawerSwipeRef.current = null;
        cancelRowLongPress();
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], [contenteditable=""], [data-no-drawer-swipe]',
        )
      ) {
        drawerSwipeRef.current = null;
        return;
      }
      const hostStrip = target?.closest<HTMLElement>('.v3-sidebar-host-filter');
      if (hostStrip && hostStrip.scrollWidth > hostStrip.clientWidth + 1) {
        drawerSwipeRef.current = null;
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      drawerSwipeRef.current = { x: t.clientX, y: t.clientY, active: true };
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!e.touches) {
        e.stopImmediatePropagation();
        return;
      }
      if (e.touches.length !== 1) {
        cancelRowLongPress();
        return;
      }
      const t = e.touches[0];
      if (!t) return;
      if (rowLongPressTimerRef.current && rowLongPressOriginRef.current) {
        if (
          Math.hypot(
            t.clientX - rowLongPressOriginRef.current.x,
            t.clientY - rowLongPressOriginRef.current.y,
          ) > 10
        ) {
          cancelRowLongPress();
        }
      }
      const s = drawerSwipeRef.current;
      if (!s || !s.active) return;
      const dx = t.clientX - s.x;
      const dy = Math.abs(t.clientY - s.y);
      if (dy > 30 && dy > Math.abs(dx)) {
        s.active = false;
        return;
      }
      if (dx <= -56 && dy < 32) {
        s.active = false;
        cancelRowLongPress();
        onCloseMobileDrawerRef.current?.();
      }
    };

    const onTouchEnd = () => {
      drawerSwipeRef.current = null;
      cancelRowLongPress();
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });

    const detachTouchGuard = attachTouchScrollGuard(el, {
      verticalScrollSelectors: ['.v3-sidebar-scroll', '.v3-header-popover-list', '.v4-rail-popover'],
      horizontalScrollSelectors: ['.v3-sidebar-host-filter'],
      allowSelfVerticalScroll: true,
    });

    return () => {
      drawerSwipeRef.current = null;
      cancelRowLongPress();
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      detachTouchGuard();
    };
  }, [isMobileTouch, collapsed]);

  useEffect(() => {
    if (!snoozeMenuKey) return;
    const raf = window.requestAnimationFrame(() => {
      const first = snoozeMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      );
      first?.focus();
    });
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (snoozeMenuRef.current?.contains(target) || snoozeTriggerRef.current?.contains(target))) {
        return;
      }
      setSnoozeMenuKey(null);
      setSnoozeMenuPos(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm()) return;
        const anchor = snoozeTriggerRef.current ?? sidebarAsideRef.current ?? snoozeMenuRef.current;
        if (anchor && !isTopmostModalContainer(anchor)) return;
        e.preventDefault();
        e.stopPropagation();
        setSnoozeMenuKey(null);
        setSnoozeMenuPos(null);
        snoozeTriggerRef.current?.focus();
      }
    };
    const onResize = () => {
      setSnoozeMenuKey(null);
      setSnoozeMenuPos(null);
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [snoozeMenuKey]);

  // Close desktop right-click context menu on outside pointerdown, Escape, or resize
  useEffect(() => {
    if (!menuPosition) return;
    const raf = window.requestAnimationFrame(() => {
      const first = ctxMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      );
      first?.focus();
    });
    const onDown = (e: PointerEvent) => {
      if (ctxMenuRef.current && ctxMenuRef.current.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasActiveConfirmArm()) return;
        const anchor = ctxTriggerRef.current ?? sidebarAsideRef.current ?? ctxMenuRef.current;
        if (anchor && !isTopmostModalContainer(anchor)) return;
        e.preventDefault();
        e.stopPropagation();
        setCtxMenu(null);
        ctxTriggerRef.current?.focus();
      }
    };
    const onResize = () => setCtxMenu(null);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', onResize);
    };
  }, [menuPosition]);

  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);
  const projectHosts = useMemo(() => {
    const byName = new Map<string, Set<string>>();
    function addHost(name: string, hostId: string) {
      const ids = byName.get(name) ?? new Set<string>();
      ids.add(hostId);
      byName.set(name, ids);
    }
    for (const p of projects) addHost(p.name, p.hostId);
    for (const item of unifiedSessions) addHost(item.projectLabel, item.hostId);
    return byName;
  }, [projects, unifiedSessions]);
  const hostNames = useMemo(() => new Map(hosts.map((host) => [host.id, host.name])), [hosts]);

  const baseFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return unifiedSessions.filter((item) => {
      if (hostFilterId && item.hostId !== hostFilterId) return false;
      if (!q) return true;
      const hay = `${item.title} ${item.task?.branchName ?? ''} ${item.projectLabel} ${item.subtitle} ${item.harness} ${item.external?.cwd ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [unifiedSessions, hostFilterId, query]);

  const activeBaseFiltered = useMemo(
    () => baseFiltered.filter((item) => item.lifecycleState !== 'settled'),
    [baseFiltered],
  );

  const harnessCounts = useMemo(
    () => countSessionsByHarness(activeBaseFiltered),
    [activeBaseFiltered],
  );

  const matchingSessions = useMemo(
    () => harnessFilter ? baseFiltered.filter((item) => item.harness === harnessFilter) : baseFiltered,
    [baseFiltered, harnessFilter],
  );
  const inboxItems = useMemo(
    () => matchingSessions.filter(isInboxAttentionSession),
    [matchingSessions],
  );
  const filtered = inboxOnly ? inboxItems : matchingSessions;
  const selectedInboxIndex = inboxItems.findIndex(isSelected);
  const nextInboxItem = !inboxItems.length || (inboxItems.length === 1 && selectedInboxIndex === 0)
    ? undefined
    : inboxItems[(selectedInboxIndex + 1) % inboxItems.length];

  const draggingItem = useMemo(
    () => (draggingThreadKey ? unifiedSessions.find((s) => s.key === draggingThreadKey) ?? null : null),
    [draggingThreadKey, unifiedSessions],
  );

  function handleDropThreadOnShelf(targetShelf: 'pinned' | 'active' | 'settled', threadKeyRaw?: string) {
    const key = threadKeyRaw || draggingThreadKey;
    setDropZoneHover(null);
    setDraggingThreadKey(null);
    if (!key) return;
    const item = unifiedSessions.find((s) => s.key === key);
    if (!item || operations.has(item.key)) return;
    if (isProtectedDrop(item, targetShelf)) {
      flashSidebarFeedback(RESIDENT_LIFECYCLE_REASON);
      return;
    }
    if (targetShelf === 'pinned') {
      if (item.lifecycleState === 'settled') {
        if (!item.pinned && restoreAndPin) restoreAndPin(item);
        else void Promise.resolve(onToggleSettle(item)).then((restored) => {
          if (restored !== false && !item.pinned) onTogglePin(item);
        });
      } else if (!item.pinned) onTogglePin(item);
    } else if (targetShelf === 'settled') {
      if (item.lifecycleState !== 'settled') onToggleSettle(item);
    } else if (targetShelf === 'active') {
      if (item.lifecycleState === 'settled') {
        onToggleSettle(item);
      } else if (item.pinned) {
        onTogglePin(item);
      }
    }
  }

  const lifecycleGroups = useMemo(
    () => partitionLifecycleBuckets(filtered, nowMs),
    [filtered, nowMs],
  );

  const settledInProjectMode = useMemo(
    () => filtered.filter((item) => item.lifecycleState === 'settled'),
    [filtered],
  );

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { groupId: string; projectId: string | null; hostId: string; name: string; repoPath?: string; rows: UnifiedSessionItem[] }
    >();
    const q = query.trim().toLowerCase();

    for (const p of projects) {
      if (hostFilterId && p.hostId !== hostFilterId) continue;
      map.set(p.id, {
        groupId: p.id,
        projectId: p.id,
        hostId: p.hostId,
        name: p.name,
        repoPath: p.repoPath,
        rows: [],
      });
    }

    for (const item of filtered) {
      if (item.lifecycleState === 'settled') continue;
      const gid = item.projectId
        ?? `label:${item.hostId}:${normalizeComparePath(item.external?.cwd) || item.projectLabel}`;
      let grp = map.get(gid);
      if (!grp) {
        grp = {
          groupId: gid,
          projectId: item.projectId,
          hostId: item.hostId,
          name: item.projectLabel,
          repoPath: item.external?.cwd ?? undefined,
          rows: [],
        };
        map.set(gid, grp);
      }
      grp.rows.push(item);
    }

    const list = Array.from(map.values()).filter((g) => {
      if (!g.projectId && g.rows.length === 0) return false;
      if ((harnessFilter || inboxOnly) && g.rows.length === 0) return false;
      if (!q) return true;
      return g.rows.length > 0 || g.name.toLowerCase().includes(q);
    });
    for (const grp of list) {
      grp.rows.sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        if (a.pinned && b.pinned) {
          const pa = a.pinOrder ?? Number.MAX_SAFE_INTEGER;
          const pb = b.pinOrder ?? Number.MAX_SAFE_INTEGER;
          if (pa !== pb) return pa - pb;
        }
        const aRun = a.status === 'running' || Boolean(a.activeWriting) ? 1 : 0;
        const bRun = b.status === 'running' || Boolean(b.activeWriting) ? 1 : 0;
        if (aRun !== bRun) return bRun - aRun;
        return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0);
      });
    }
    const latestMsOf = (rows: UnifiedSessionItem[]) => {
      let max = 0;
      for (const r of rows) {
        const t = Date.parse(r.updatedAt);
        if (Number.isFinite(t) && t > max) max = t;
      }
      return max;
    };
    list.sort((a, b) => {
      const aHas = a.rows.length > 0;
      const bHas = b.rows.length > 0;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas) {
        const aFallback = !a.projectId && a.name === '默认工作区';
        const bFallback = !b.projectId && b.name === '默认工作区';
        if (aFallback !== bFallback) return aFallback ? 1 : -1;
        const aLatest = latestMsOf(a.rows);
        const bLatest = latestMsOf(b.rows);
        if (bLatest !== aLatest) return bLatest - aLatest;
        if (b.rows.length !== a.rows.length) return b.rows.length - a.rows.length;
      }
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [projects, filtered, hostFilterId, query, harnessFilter, inboxOnly]);

  // Host resource pressure check (>= 88% RAM or < 10 GiB free disk)
  const hostPressure = useMemo(() => {
    if (!currentHost?.online || !currentHost.metrics) return null;
    if (Date.now() < pressureDismissedUntil) return null;
    const m = currentHost.metrics;
    const memPct =
      m.memTotalBytes && m.memUsedBytes && m.memTotalBytes > 0
        ? Math.round((m.memUsedBytes / m.memTotalBytes) * 100)
        : null;
    const freeGb =
      typeof m.diskFreeBytes === 'number' && m.diskFreeBytes >= 0
        ? +(m.diskFreeBytes / (1024 ** 3)).toFixed(1)
        : null;
    const highMem = memPct !== null && memPct >= 88;
    const lowDisk = freeGb !== null && freeGb < 10;
    if (!highMem && !lowDisk) return null;
    return {
      hostName: currentHost.name,
      memPct,
      freeGb,
      summary: highMem
        ? `${currentHost.name} 内存吃紧 (${memPct}%)`
        : `${currentHost.name} 磁盘空间不足 (${freeGb} GB)`,
    };
  }, [currentHost, pressureDismissedUntil]);

  useBackDismiss(Boolean(pressureOpen && hostPressure), () => setPressureOpen(false), 'host-pressure-modal');
  useModalFocus({
    open: Boolean(pressureOpen && hostPressure),
    containerRef: pressureCardRef,
    onClose: () => setPressureOpen(false),
  });

  function toggleSection(key: string) {
    setCollapsedSections((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_SECTIONS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }

  function isSelected(item: UnifiedSessionItem): boolean {
    if (item.kind === 'task' && selection.kind === 'task') return selection.id === item.id;
    if (item.kind === 'external' && selection.kind === 'external') return selection.id === item.id;
    return false;
  }

  function handleSelect(item: UnifiedSessionItem) {
    closeRowActions();
    if (isMobileTouch) setShowFilterRows(false);
    onSelectSession(item.kind === 'task' ? { kind: 'task', id: item.id } : { kind: 'external', id: item.id });
    onCloseMobileDrawer?.();
  }

  function startRename(item: UnifiedSessionItem) {
    if (!onRenameSession) return;
    renameSkipBlurRef.current = false;
    setRenamingKey(item.key);
    setRenameDraft(item.title);
    window.setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 0);
  }

  function commitRename(item: UnifiedSessionItem, fromBlur = false) {
    if (fromBlur && renameSkipBlurRef.current) {
      renameSkipBlurRef.current = false;
      return;
    }
    if (!fromBlur) {
      renameSkipBlurRef.current = true;
    }
    const trimmed = renameDraft.trim();
    setRenamingKey(null);
    if (trimmed && trimmed !== item.title) {
      onRenameSession?.(item, trimmed);
    }
  }

  function startSidebarResize(e: React.PointerEvent) {
    if (!onWidthChange) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = width ?? 268;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent) => {
      const next = startW + (ev.clientX - startX);
      if (next < 150) {
        onCollapse?.();
        cleanup();
        return;
      }
      onWidthChange(Math.max(220, Math.min(420, Math.round(next))));
    };
    const cleanup = () => {
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      resizeCleanupRef.current = null;
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  function runRestartThread(item: UnifiedSessionItem) {
    if (!onRestartThread || restartingRef.current.has(item.key)) return;
    restartingRef.current.add(item.key);
    setRestartingKey(item.key);
    onCloseMobileDrawer?.();
    void Promise.resolve(onRestartThread(item))
      .catch((err) => {
        flashSidebarFeedback(formatUiError(err, '重启会话失败，请重试'), 'error');
      })
      .finally(() => {
        restartingRef.current.delete(item.key);
        setRestartingKey((cur) => (cur === item.key ? null : cur));
      });
  }

  function triggerAddProject() {
    if (onOpenAddProject) {
      onOpenAddProject(hostFilterId ?? currentHost?.id ?? null);
      return;
    }
    setAddProjError(null);
    setShowAddProj((v) => !v);
  }

  async function handleQuickAddProject(e: FormEvent) {
    e.preventDefault();
    const targetHostId = hostFilterId ?? currentHost?.id ?? '';
    const cleanPath = newProjPath.trim();
    const derivedName =
      newProjName.trim() ||
      cleanPath
        .replace(/[\\/]+$/, '')
        .split(/[\\/]/)
        .pop()
        ?.trim() ||
      '';
    if (!targetHostId) {
      setAddProjError('请先配对并选择一台宿主机');
      return;
    }
    if (!cleanPath || !derivedName) {
      setAddProjError('请输入有效的宿主机项目目录路径');
      return;
    }
    setAddProjBusy(true);
    setAddProjError(null);
    try {
      const created = await projectsApi.create({
        hostId: targetHostId,
        name: derivedName,
        repoPath: cleanPath,
      });
      onProjectCreated?.(created);
      setNewProjName('');
      setNewProjPath('');
      setShowAddProj(false);
      flashSidebarFeedback(`已登记项目「${created.name}」`);
    } catch (err) {
      setAddProjError(formatUiError(err, '登记项目失败'));
    } finally {
      setAddProjBusy(false);
    }
  }

  function sessionIdentity(item: UnifiedSessionItem) {
    const host = activeHosts.find((h) => h.id === item.hostId);
    return [item.projectLabel, item.task?.branchName, host?.name ?? item.hostId].filter(Boolean).join(' · ');
  }

  function rowDetails(item: UnifiedSessionItem) {
    const roleLabels: Record<string, string> = {
      orchestrator: '编排', implementer: '实现', reviewer: '审查',
      planner: '规划', debugger: '排障', evolver: '自进化',
    };
    const tps = item.kind === 'task' ? sessionTpsByTaskId?.[item.id]?.currentTps : undefined;
    return [
      sessionIdentity(item), item.harness.toUpperCase(),
      item.kind === 'external' ? item.subtitle : item.originKind === 'external_resumed' ? '已接管' : '托管',
      item.external?.cwd, item.isResident ? '常驻自进化' : null,
      item.role && !(item.isResident && item.role === 'evolver') ? roleLabels[item.role] ?? item.role : null,
      item.parentTitle && `父任务 ${item.parentTitle}`,
      item.supersededAttempts ? `已合并 ${item.supersededAttempts} 次重试` : null,
      tps && tps > 0 ? `TPS ${formatTpsNumber(tps)}` : null,
      item.snoozedUntil === INDEFINITE_SNOOZE ? '无限期延后' :
        item.snoozedUntil && item.snoozedUntil > nowMs ? `延后至 ${formatFullTimestamp(new Date(item.snoozedUntil).toISOString())}` : null,
      formatFullTimestamp(item.updatedAt),
    ].filter(Boolean).join(' · ');
  }

  function renderSingleRow(item: UnifiedSessionItem, isChild = false) {
    const selected = isSelected(item);
    const isSettled = item.lifecycleState === 'settled';
    const lifecycleOperation = operations.get(item.key);
    const controls = residentLifecycleControls(item, Boolean(lifecycleOperation));
    const isSnoozed =
      item.snoozedUntil != null &&
      (item.snoozedUntil === INDEFINITE_SNOOZE || item.snoozedUntil > nowMs);
    const wtProg = item.kind === 'task' ? worktreeProgressByTask[item.id] : undefined;
    const showWtProgress = Boolean(wtProg && wtProg.phase !== 'ready');
    const showRestart =
      !isSettled && item.kind === 'task' && (item.status === 'failed' || item.status === 'cancelled');
    const isRenaming = renamingKey === item.key;
    const isDragTarget = dragOverKey === item.key;
    const state = sessionState(item, isSnoozed);
    const { label: status, icon, tone } = sessionStates[state];
    const compactStatus = state === 'completed' || state === 'external' || state === 'settled';
    const identity = sessionIdentity(item);
    // Lead with the varying part so truncation cannot hide which host owns a same-named project.
    const multipleHosts = (projectHosts.get(item.projectLabel)?.size ?? 0) > 1;
    const hostName = multipleHosts
      ? activeHosts.find((host) => host.id === item.hostId)?.name ?? item.hostId
      : null;
    const projectLabel = hostName ? `${hostName} · ${item.projectLabel}` : item.projectLabel;
    // The project heading owns the shared label. The mixed history section
    // and lifecycle view still need the complete identity on each row.
    const groupedByProject = mode === 'project' && !isSettled;
    const hasSource = Boolean(item.task?.branchName || item.kind === 'external');
    const contextLabel = groupedByProject
      ? hostName ?? (hasSource ? null : item.harness.toUpperCase())
      : projectLabel;
    const isRunningRow = state === 'running';
    const isAttentionRow = !isSettled && (isInboxAttentionSession(item) || Boolean(wtProg?.requiresApproval));
    const isIdleRow = !isRunningRow && !isAttentionRow && !selected;
    const rowTps = item.kind === 'task' ? sessionTpsByTaskId?.[item.id] : undefined;
    const currentTps = rowTps?.currentTps ?? 0;
    const showRowTps = isRunningRow && !showWtProgress && currentTps > 0;

    const actionsExpanded = !isMobileTouch && !isRenaming && expandedActionsKey === item.key;
    const actionsId = `thread-actions-${encodeURIComponent(item.key)}`;

    const selectionRow = (
      <div
        role="button"
        tabIndex={0}
        data-tone={tone}
        aria-current={selected ? 'true' : undefined}
        aria-label={[item.title, status, item.unread && '未读', projectLabel, item.task?.branchName, item.harness].filter(Boolean).join(' · ')}
        draggable={isFinePointerDevice() && !isRenaming && !lifecycleOperation && mode === 'lifecycle'}
        aria-busy={lifecycleOperation?.slow || undefined}
        className={`v3-thread-row ${selected ? 'selected' : ''} ${item.unread ? 'unread' : ''} ${isRunningRow ? 'is-running' : ''} ${isAttentionRow ? 'is-attention' : ''} ${isIdleRow ? 'is-idle' : ''} ${isSettled ? 'receded' : ''} ${isChild ? 'is-child' : ''} ${isDragTarget ? 'drag-file-target' : ''} ${draggingThreadKey === item.key ? 'is-dragging' : ''}`}
        onClick={() => {
          if (rowLongPressFiredRef.current) {
            rowLongPressFiredRef.current = false;
            return;
          }
          if (!isRenaming) handleSelect(item);
        }}
        onTouchStart={(e) => {
          if (!isRenaming) startRowLongPress(e, item);
        }}
        onTouchMove={moveRowLongPress}
        onTouchEnd={cancelRowLongPress}
        onTouchCancel={cancelRowLongPress}
        onContextMenu={(e) => {
          if (!isFinePointerDevice()) {
            e.preventDefault();
            return;
          }
          if (isRenaming) return;
          e.preventDefault();
          e.stopPropagation();
          ctxTriggerRef.current = e.currentTarget;
          setSnoozeMenuKey(null);
          setSnoozeMenuPos(null);
          const menuW = 204;
          const menuH =
            (onSnoozeSession && item.lifecycleState !== 'settled' ? 320 : 250) +
            (item.isResident ? 54 : 0);
          const x = Math.max(8, Math.min(window.innerWidth - menuW - 8, e.clientX));
          const y = Math.max(8, Math.min(window.innerHeight - menuH - 8, e.clientY));
          setCtxMenu({ key: item.key, x, y });
        }}
        onDragStart={(e) => {
          if (!isFinePointerDevice() || isRenaming || lifecycleOperation) return;
          e.dataTransfer.setData(THREAD_DRAG_MIME, item.key);
          e.dataTransfer.effectAllowed = 'move';
          setDraggingThreadKey(item.key);
          setCtxMenu(null);
        }}
        onDragEnd={() => {
          setDraggingThreadKey(null);
          setDropZoneHover(null);
        }}
        onDoubleClick={(e) => {
          if (!onRenameSession || (e.target as Element).closest('button, input')) return;
          if (typeof window !== 'undefined' && window.matchMedia?.('(hover: none)').matches) {
            return;
          }
          e.stopPropagation();
          startRename(item);
        }}
        onKeyDown={(e) => {
          if (isRenaming) return;
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.target !== e.currentTarget) return;
          if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
            e.preventDefault();
            closeRowActions();
            setActionSheetKey(item.key);
          } else if (e.key === 'F2' && onRenameSession) {
            e.preventDefault();
            startRename(item);
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelect(item);
          }
        }}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes(THREAD_DRAG_MIME)) return;
          if (!onDropFilesOnSession || !e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          e.stopPropagation();
          if (dragOverKey !== item.key) setDragOverKey(item.key);
        }}
        onDragLeave={() => {
          if (dragOverKey === item.key) setDragOverKey(null);
        }}
        onDrop={(e) => {
          if (e.dataTransfer.types.includes(THREAD_DRAG_MIME)) return;
          if (!onDropFilesOnSession) return;
          const files = Array.from(e.dataTransfer.files ?? []);
          setDragOverKey(null);
          if (files.length === 0) return;
          e.preventDefault();
          e.stopPropagation();
          onDropFilesOnSession(item, files);
          onCloseMobileDrawer?.();
        }}
        title={isDragTarget ? `松手将文件附加到「${item.title}」` : undefined}
      >
        <span className="session-mark" aria-hidden="true">
          <SessionGlyph name={icon} />
          {item.unread && <span className="v3-thread-unread" />}
        </span>
        <div className="v3-thread-body">
          <div className="v3-thread-top">
            {isRenaming ? (
              <input
                ref={renameInputRef}
                className="v3-thread-rename-input"
                aria-label="重命名会话标题"
                maxLength={160}
                value={renameDraft}
                onClick={(e) => e.stopPropagation()}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={() => commitRename(item, true)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitRename(item, false);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    renameSkipBlurRef.current = true;
                    setRenamingKey(null);
                  }
                }}
              />
            ) : (
              <span className="v3-thread-title" title={item.title}>
                {item.title}
              </span>
            )}
            <time className="v3-thread-time" dateTime={item.updatedAt} title={formatFullTimestamp(item.updatedAt)}>
              {formatShortTime(item.updatedAt)}
            </time>
          </div>
          {item.isResident && <span className="v3-thread-resident">常驻自进化</span>}
          <div className="v3-thread-sub">
            <span className="session-harness">
              <HarnessBadge harness={item.harness} size="xs" />
            </span>
            {contextLabel && (
              <span className={`v3-thread-project${multipleHosts ? ' has-host' : ''}`} title={projectLabel}>
                <bdi dir="auto">{contextLabel}</bdi>
              </span>
            )}
            {hasSource && (
              <>
                {contextLabel && <span aria-hidden="true">·</span>}
                <span className="session-source">
                  {item.task?.branchName ? (
                    <>
                      <SessionGlyph name="branch" />
                      <span className="v3-thread-branch" title={item.task.branchName}>
                        <bdi dir="ltr">{item.task.branchName}</bdi>
                      </span>
                    </>
                  ) : '本地历史'}
                </span>
              </>
            )}
            {showRowTps && (
              <span className={`v3-thread-tps mono ${rowTps?.phase === 'streaming' ? 'is-streaming' : ''}`}>
                TPS {formatTpsNumber(currentTps)}
              </span>
            )}
            <span
              data-status={state}
              className={`v3-thread-status${compactStatus ? ' cc-sr-only' : ''}`}
            >
              {status}
            </span>
          </div>
          {showWtProgress && wtProg && (
            <div className="v3-wt-progress">
              <div className="v3-wt-progress-text">
                {wtProg.requiresApproval ? '需确认 Setup 脚本' : wtProg.message}
              </div>
              <div className="v3-wt-progress-track">
                <div
                  className={`v3-wt-progress-bar ${wtProg.requiresApproval ? 'warn' : ''}`}
                  style={{ width: `${Math.min(100, Math.max(0, wtProg.percent ?? 0))}%` }}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    );

    return (
      <div
        key={item.key}
        className="v3-thread-card"
        onKeyDown={(e) => {
          if (!actionsExpanded || snoozeMenuKey || ctxMenu || e.defaultPrevented || e.key !== 'Escape') return;
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          e.preventDefault();
          e.stopPropagation();
          closeRowActions();
          e.currentTarget.querySelector<HTMLButtonElement>('.v3-thread-more-btn')?.focus();
        }}
      >
        {selectionRow}
        <button
          type="button"
          className="v3-thread-more-btn"
          aria-label={`会话详情与操作 · ${item.title} · ${identity}`}
          aria-haspopup={isMobileTouch ? 'dialog' : undefined}
          aria-expanded={isMobileTouch ? undefined : actionsExpanded}
          aria-controls={actionsExpanded ? actionsId : undefined}
          title="会话详情与操作"
          disabled={isRenaming}
          onClick={(event) => {
            setCtxMenu(null);
            closeRowActions();
            if (isMobileTouch) {
              event.currentTarget.focus();
              setActionSheetKey(item.key);
            } else if (!actionsExpanded) {
              setExpandedActionsKey(item.key);
            }
          }}
        >
          <MoreHorizontalIcon size={16} />
        </button>
        {actionsExpanded && (
          <div id={actionsId} className="v3-thread-actions">
            {showRestart && onRestartThread && (
              <button
                type="button"
                className="v3-restart-chip"
                disabled={restartingKey === item.key}
                aria-label={`重启并恢复会话「${item.title}」 · ${identity}`}
                onTouchStart={(e) => {
                  e.stopPropagation();
                  cancelRowLongPress();
                }}
                onTouchEnd={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  runRestartThread(item);
                }}
              >
                {restartingKey === item.key ? '重启中…' : '重启'}
              </button>
            )}
            <button
              type="button"
              className="v3-thread-action-btn"
              aria-label={`会话详情「${item.title}」 · ${identity}`}
              title="查看会话详情"
              onClick={(event) => {
                event.stopPropagation();
                setActionSheetKey(item.key);
              }}
            >
              <InfoIcon size={14} />
            </button>
            {onRenameSession && (
              <button
                type="button"
                className="v3-thread-action-btn"
                title="重命名 (双击或 F2)"
                aria-label={`重命名会话「${item.title}」`}
                onClick={(e) => {
                  e.stopPropagation();
                  startRename(item);
                }}
              >
                <EditPenIcon size={11} />
              </button>
            )}
            <button
              type="button"
              className="v3-thread-action-btn"
              title={item.pinned ? '取消置顶' : '置顶会话'}
              aria-label={item.pinned ? `取消置顶会话「${item.title}」` : `置顶会话「${item.title}」`}
              aria-pressed={item.pinned}
              {...controls.pin}
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(item);
              }}
            >
              {lifecycleOperation?.slow ? (
                <span className="v3-spinner cc-sidebar-lifecycle-spinner" />
              ) : (
                <PinIcon size={11} filled={item.pinned} />
              )}
            </button>
            {onSnoozeSession && !isSettled && (
              <div
                className="v3-snooze-wrap"
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  className={`v3-thread-action-btn ${isSnoozed ? 'active' : ''}`}
                  title={isSnoozed ? '管理延后提醒' : '延后提醒 Snooze（遇审批/报错自动唤醒）'}
                  aria-label={isSnoozed ? `管理延后提醒「${item.title}」` : `延后提醒「${item.title}」`}
                  aria-haspopup="menu"
                  aria-expanded={snoozeMenuKey === item.key}
                  onClick={(e) => {
                    if (snoozeMenuKey === item.key) {
                      setSnoozeMenuKey(null);
                      setSnoozeMenuPos(null);
                      return;
                    }
                    snoozeTriggerRef.current = e.currentTarget;
                    setCtxMenu(null);
                    const rect = e.currentTarget.getBoundingClientRect();
                    const menuW = 148;
                    const menuH = isSnoozed ? 148 : 114;
                    const openUp = window.innerHeight - rect.bottom < menuH + 12;
                    const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW));
                    const top = openUp ? Math.max(8, rect.top - menuH - 4) : rect.bottom + 4;
                    setSnoozeMenuPos({ left, top, openUp });
                    setSnoozeMenuKey(item.key);
                  }}
                >
                  <ClockIcon size={11} />
                </button>
                {snoozeMenuKey === item.key &&
                  snoozeMenuPos &&
                  typeof document !== 'undefined' &&
                  createPortal(
                    <div
                      ref={snoozeMenuRef}
                      className="v3-snooze-menu is-portaled"
                      role="menu"
                      aria-label="延后提醒选项"
                      style={{
                        position: 'fixed',
                        left: snoozeMenuPos.left,
                        top: snoozeMenuPos.top,
                        right: 'auto',
                        zIndex: 230,
                      }}
                      onPointerDown={(e) => e.stopPropagation()}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) =>
                        handlePopupMenuKeyDown(
                          e,
                          snoozeMenuRef.current,
                          () => {
                            setSnoozeMenuKey(null);
                            setSnoozeMenuPos(null);
                          },
                          snoozeTriggerRef.current,
                        )
                      }
                    >
                      {SNOOZE_PRESET_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onSnoozeSession(item, opt.resolveUntilMs());
                            setSnoozeMenuKey(null);
                            setSnoozeMenuPos(null);
                          }}
                        >
                          {opt.menuLabel}
                        </button>
                      ))}
                      {isSnoozed && (
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            onSnoozeSession(item, null);
                            setSnoozeMenuKey(null);
                            setSnoozeMenuPos(null);
                          }}
                        >
                          取消延后
                        </button>
                      )}
                    </div>,
                    document.body,
                  )}
              </div>
            )}
            <button
              type="button"
              className="v3-thread-action-btn"
              title={isSettled ? '恢复到活跃' : `结案 Settle (5s 可 ${formatShortcutForOs('⌘Z')} 撤销)`}
              aria-label={isSettled ? `恢复会话「${item.title}」到活跃` : `结案会话「${item.title}」`}
              {...controls.settle}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSettle(item);
              }}
            >
              {isSettled ? <ReplyIcon size={11} /> : <CheckIcon size={11} />}
            </button>
          </div>
        )}
      </div>
    );
  }

  function renderNestedNode(node: NestedSessionNode) {
    const childOpen = expandedChildren[node.root.key] ?? node.children.some(isSelected);
    return (
      <div key={node.root.key} className="v3-thread-node">
        {renderSingleRow(node.root, false)}
        {node.children.length > 0 && (
          <div className="v3-thread-children-wrap">
            <button
              type="button"
              className="v3-thread-children-toggle"
              aria-expanded={childOpen}
              onClick={() =>
                setExpandedChildren((prev) => ({ ...prev, [node.root.key]: !childOpen }))
              }
            >
              <ChevronRightIcon size={11} className={`v3-chev-svg ${childOpen ? 'open' : ''}`} />
              <LayersIcon size={11} />
              <span>{node.children.length} 个协同子任务</span>
            </button>
            {childOpen && (
              <div className="v3-thread-children-list">
                {node.children.map((child) => renderSingleRow(child, true))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  const completedInActive = showFilterRows && mode === 'lifecycle'
    ? lifecycleGroups
        .find((section) => section.key === 'active')
        ?.rows.filter((item) => canBatchSettleSession(item, nowMs) && !operations.has(item.key)) ?? []
    : [];
  const batchKey = JSON.stringify(completedInActive.map((item) => item.key).sort());
  const batchArmed = batchSettleConfirm.armedKey === batchKey;
  const hasHostOrHarnessFilter = harnessFilter !== null || Boolean(hostFilterId);
  const hasClearableFilter =
    hasHostOrHarnessFilter || inboxOnly || query.trim().length > 0;
  function resetFilters() {
    setHarnessFilter(null);
    setInboxOnly(false);
    setQuery('');
    onChangeHostFilter?.(null);
  }
  const awaitingWorkspace = !sessionsReady && unifiedSessions.length === 0;
  const loadingSessions = awaitingWorkspace && (!sessionsError || retrying);
  async function retrySessions() {
    if (retrying || !onRetrySessions) return;
    setRetrying(true);
    try {
      await onRetrySessions();
    } catch (err) {
      flashSidebarFeedback(formatUiError(err, '加载会话失败，请重试'), 'error');
    } finally {
      setRetrying(false);
    }
  }

  const hasRefreshErrorWithRows = !awaitingWorkspace && Boolean(sessionsError);
  const viewCount = hasClearableFilter ? (
    <button type="button" className="cc-sidebar-filter-reset" onClick={resetFilters}>
      重置筛选
    </button>
  ) : hasRefreshErrorWithRows ? (
    onRetrySessions ? (
      <button
        type="button"
        className="cc-sidebar-refresh-error-btn"
        data-tip={sessionsError ?? '会话同步失败'}
        aria-label="会话刷新失败，点击重试"
        disabled={retrying}
        onClick={() => void retrySessions()}
      >
        {retrying ? '重试中…' : '刷新失败 · 重试'}
      </button>
    ) : (
      <span className="cc-sidebar-refresh-error-text" role="status">
        刷新失败
      </span>
    )
  ) : (
    <span className="cc-sidebar-view-count" aria-live="polite">
      {awaitingWorkspace ? (loadingSessions ? '加载中…' : '加载失败') : `${filtered.length} 个会话`}
    </span>
  );

  return (
    <aside
      ref={sidebarAsideRef}
      data-workspace-area="sidebar"
      className={`v3-sidebar session-rail ${collapsed ? 'collapsed' : ''}`}
      style={!collapsed && width ? { width } : undefined}
      aria-label="会话列表"
      aria-hidden={collapsed || undefined}
      inert={collapsed || undefined}
    >
      {headerSlot && <div className="session-cap">{headerSlot}</div>}
      <div
        className="v3-sidebar-controls session-controls"
        data-escape-trap={showFilterRows || undefined}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Escape' && showFilterRows && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            closeFilters();
          }
        }}
      >
        <div className="cc-sidebar-cta-row">
          {onOpenNewTask && (
            <button
              type="button"
              className="cc-sidebar-primary-cta"
              data-tip="打开独立新建会话窗口"
              aria-label="新建会话"
              onClick={() => onOpenNewTask()}
            >
              <span aria-hidden="true">＋ </span>
              <span>新建会话</span>
            </button>
          )}
          <button
            type="button"
            className="cc-sidebar-secondary-cta v4-sidebar-add-proj-btn"
            data-tip="新建项目（浏览目录 / 扫描 / 克隆）"
            aria-label="新建项目"
            onClick={triggerAddProject}
          >
            <span className="cc-sidebar-sec-label">新建项目</span>
          </button>
        </div>

        <div className="v5-sidebar-search-row">
          <div className="v3-search-box" style={{ flex: 1 }}>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === 'Escape' && query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery('');
                }
              }}
              placeholder="搜索会话、项目或分支"
              aria-label="筛选会话、项目或分支"
            />
            {query.trim().length > 0 && (
              <button
                type="button"
                className="v4-search-clear-btn"
                data-tip="清空搜索"
                aria-label="清空搜索"
                onClick={(event) => {
                  event.currentTarget.parentElement?.querySelector('input')?.focus();
                  setQuery('');
                }}
              >
                <CloseIcon size={11} />
              </button>
            )}
            {onOpenJumpPalette && (
              <button
                type="button"
                className="v4-search-jump-kbd"
                onClick={onOpenJumpPalette}
                data-tip="全局快速跳转"
                data-kbd={formatShortcutForOs('⌘J')}
                aria-label="快速跳转会话、文件或命令"
              >
                {isMobileTouch ? <CommandIcon size={13} /> : formatShortcutForOs('⌘J')}
              </button>
            )}
          </div>
        </div>
        <div className="session-modes">
          <div className="session-modes-leading">
            <button
              ref={filterTriggerRef}
              type="button"
              className={isMobileTouch ? 'v5-filter-toggle-btn' : 'cc-desktop-filter-toggle'}
              aria-expanded={showFilterRows}
              aria-controls={controlsId}
              aria-label={`${mode === 'lifecycle' ? '生命周期' : '按项目'} · ${showFilterRows ? '收起' : '展开'}筛选与分组`}
              onClick={() => setShowFilterRows((open) => !open)}
            >
              {mode === 'lifecycle' ? '生命周期' : '按项目'} <span aria-hidden="true">▾</span>
            </button>
            {!showFilterRows && inboxItems.length > 0 && (
              <button
                type="button"
                className="cc-sidebar-inbox-badge"
                data-tip="展开待处理会话分拣"
                aria-label={`待处理 ${inboxItems.length} 条，点击展开筛选与分拣`}
                onClick={() => {
                  setShowFilterRows(true);
                  window.requestAnimationFrame(() => {
                    sidebarAsideRef.current
                      ?.querySelector<HTMLElement>('.v3-inbox-triage-bar button')
                      ?.focus({ preventScroll: true });
                  });
                }}
              >
                待处理 {inboxItems.length}
              </button>
            )}
          </div>
          {viewCount}
        </div>
        {showAddProj && (
          <form
            onSubmit={handleQuickAddProject}
            className="cc-rail-add-form"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape' && !addProjBusy) {
                e.preventDefault();
                e.stopPropagation();
                setShowAddProj(false);
              }
            }}
          >
            {currentHost && (
              <div className="cc-rail-add-hint">
                目标宿主机：{activeHosts.find((h) => h.id === (hostFilterId ?? currentHost.id))?.name ?? currentHost.name}
              </div>
            )}
            <input
              autoFocus
              className="cc-input cc-rail-add-input mono"
              required
              value={newProjPath}
              onChange={(e) => {
                const next = e.target.value;
                setNewProjPath(next);
                if (addProjError) setAddProjError(null);
                if (!newProjName.trim()) {
                  const seg = next.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
                  if (seg) setNewProjName(seg);
                }
              }}
              placeholder={currentHost?.cloneRoot ? `${currentHost.cloneRoot}/my-app` : 'E:/githome/my-app'}
            />
            <input
              className="cc-input cc-rail-add-input"
              required
              value={newProjName}
              onChange={(e) => {
                setNewProjName(e.target.value);
                if (addProjError) setAddProjError(null);
              }}
              placeholder="项目名称（自动取目录名）"
            />
            {addProjError && (
              <div className="cc-rail-add-error" role="alert">{addProjError}</div>
            )}
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <Button type="button" size="sm" variant="ghost" disabled={addProjBusy} onClick={() => setShowAddProj(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" variant="primary" loading={addProjBusy} loadingLabel="登记中…" disabled={addProjBusy}>
                登记
              </Button>
            </div>
          </form>
        )}

        <div id={controlsId} className="session-filters" hidden={!showFilterRows} aria-label="筛选、分组与工作台工具" role="region">
          <div className={`v3-seg-row ${isMobileTouch ? 'v5-mobile-filter-fold' : ''}`}>
            <div className="v3-segmented cc-sidebar-mode-seg" role="group" aria-label="分组视图">
              <button
                type="button"
                aria-pressed={mode === 'lifecycle'}
                className={mode === 'lifecycle' ? 'active' : ''}
                aria-label="生命周期视图"
                onClick={() => switchGrouping('lifecycle')}
              >
                <ActivityIcon size={13} />
                <span>按状态</span>
              </button>
              <button
                type="button"
                aria-pressed={mode === 'project'}
                className={mode === 'project' ? 'active' : ''}
                aria-label="按项目仓库分组"
                onClick={() => switchGrouping('project')}
              >
                <FolderIcon size={13} />
                <span>按项目</span>
              </button>
            </div>
            {onDiscoverProjects && (
              <DisabledHint
                disabled={!currentHost?.online}
                reason={!currentHost?.online ? '当前宿主机离线，上线后可同步项目与本地历史' : undefined}
              >
                <button
                  type="button"
                  className="v4-rail-icon-btn v4-sidebar-sync-btn"
                  disabled={syncing || !currentHost?.online}
                  onClick={onDiscoverProjects}
                  aria-label="同步宿主机项目与本地历史"
                >
                  <RefreshIcon size={14} className={syncing ? 'v5-spin' : undefined} />
                </button>
              </DisabledHint>
            )}
          </div>
          {(inboxItems.length > 0 || inboxOnly) && (
            <div className="v3-inbox-triage-bar" role="region" aria-label="待处理收件箱分拣">
              <button
                type="button"
                className={`v3-inbox-triage-pill ${inboxOnly ? 'active' : ''}`}
                aria-pressed={inboxOnly}
                onClick={() => setInboxOnly((v) => !v)}
              >
                <ShieldAlertIcon size={13} />
                <span>{isMobileTouch ? '待处理' : '待处理收件箱'} ({formatSessionCountBadge(inboxItems.length)})</span>
              </button>
              {nextInboxItem && (
                <button
                  type="button"
                  className={`v3-inbox-next-btn ${isMobileTouch ? 'is-icon-only' : ''}`}
                  data-tip={`下一条 · ${nextInboxItem.title}`}
                  aria-label="跳转到下一条待处理会话"
                  onClick={() => handleSelect(nextInboxItem)}
                >
                  {!isMobileTouch && <span>下一条</span>}
                  <ArrowRightIcon size={isMobileTouch ? 14 : 11} />
                </button>
              )}
            </div>
          )}

          {showFilterRows && activeHosts.length > 1 && onChangeHostFilter && (
            <div className="v3-sidebar-host-filter" role="group" aria-label="按宿主机筛选">
              <span className="cc-filter-strip-label">主机</span>
              <button
                type="button"
                className={`v3-host-filter-chip ${!hostFilterId ? 'active' : ''}`}
                aria-pressed={!hostFilterId}
                onClick={() => onChangeHostFilter(null)}
              >
                全部
              </button>
              {activeHosts.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className={`v3-host-filter-chip ${hostFilterId === h.id ? 'active' : ''}`}
                  aria-pressed={hostFilterId === h.id}
                  data-tip={`${h.name} (${h.online ? '在线' : '离线'})`}
                  onClick={() => onChangeHostFilter(hostFilterId === h.id ? null : h.id)}
                >
                  <span className={`cc-dot ${h.online ? 'cc-dot-online' : 'cc-dot-offline'}`} style={{ flexShrink: 0 }} />
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {h.name}
                  </span>
                </button>
              ))}
            </div>
          )}

          {showFilterRows && (
            <div
              className="v4-harness-filter v5-harness-icon-grid"
              role="group"
              aria-label="按 Harness 筛选会话"
            >
              <button
                type="button"
                className={`v4-harness-chip v5-h-icon-chip ${harnessFilter === null ? 'active' : ''}`}
                aria-pressed={harnessFilter === null}
                data-tip={`全部会话（${harnessCounts.total}）`}
                aria-label={`全部会话（${harnessCounts.total}）`}
                onClick={() => setHarnessFilter(null)}
              >
                <LayersIcon size={12} />
                <span className="v4-harness-count mono">
                  {formatSessionCountBadge(harnessCounts.total)}
                </span>
              </button>
              {SIDEBAR_HARNESS_OPTIONS.filter((opt) => {
                const count = harnessCounts.byHarness[opt.harness] ?? 0;
                if (count > 0 || harnessFilter === opt.harness) return true;
                const installedSet = new Set(
                  activeHosts.flatMap((h) => (h.clis ?? []).filter((c) => c.installed).map((c) => c.kind)),
                );
                if (installedSet.size > 0) return installedSet.has(opt.harness);
                return opt.alwaysShow;
              }).map((opt) => {
                const rawCount = harnessCounts.byHarness[opt.harness] ?? 0;
                const isActive = harnessFilter === opt.harness;
                return (
                  <button
                    key={opt.harness}
                    type="button"
                    className={`v4-harness-chip v5-h-icon-chip h-${opt.cls} ${isActive ? 'active' : ''} ${rawCount === 0 && !isActive ? 'is-zero' : ''}`}
                    aria-pressed={isActive}
                    data-tip={`${opt.label}（${rawCount}）`}
                    aria-label={`${opt.label}（${rawCount}）`}
                    onClick={() => setHarnessFilter((cur) => (cur === opt.harness ? null : opt.harness))}
                  >
                    <HarnessGlyph harness={opt.harness} size={12} />
                    <span className="v4-harness-count mono">{formatSessionCountBadge(rawCount)}</span>
                  </button>
                );
              })}
            </div>
          )}

          {completedInActive.length > 0 && onBatchSettleCompleted && (
            <button
              type="button"
              className={`v3-rail-batch-btn ${batchArmed ? 'v3-inline-confirm-danger' : ''}`}
              disabled={batchPending}
              title={`将 ${completedInActive.length} 条已完成会话一键结案（5s 可 ${formatShortcutForOs('⌘Z')} 撤销）`}
              onClick={() => {
                batchSettleConfirm.trigger(batchKey, () => onBatchSettleCompleted(completedInActive));
              }}
            >
              {batchArmed
                ? `确认清理 (${completedInActive.length})？`
                : `清理已完成 (${completedInActive.length})`}
            </button>
          )}
          {toolsSlot}
        </div>
        {sidebarFeedback && (
          <div
            role={sidebarFeedback.tone === 'error' ? 'alert' : 'status'}
            style={{
              fontSize: 'var(--fs-num, 11.5px)',
              padding: '5px 8px',
              borderRadius: 'var(--radius-control, 7px)',
              background: sidebarFeedback.tone === 'error' ? 'var(--redwash)' : 'var(--well)',
              color: sidebarFeedback.tone === 'error' ? 'var(--red)' : 'var(--dim)',
              border: `1px solid ${sidebarFeedback.tone === 'error' ? 'var(--redline)' : 'var(--hair)'}`,
            }}
          >
            {sidebarFeedback.text}
          </div>
        )}
      </div>

      <div
        className="v3-sidebar-scroll"
        onScroll={() => {
          cancelRowLongPress();
          if (snoozeMenuKey) {
            setSnoozeMenuKey(null);
            setSnoozeMenuPos(null);
          }
          if (ctxMenu) setCtxMenu(null);
        }}
      >
        {/* T3 Code Drag-and-Drop Quick Organization Shelf (appears while dragging a thread) */}
        {draggingItem && mode === 'lifecycle' && (
          <div className="v3-rail-drop-shelf" aria-label="拖拽归类目标区">
            {!draggingItem.pinned && (
              <div
                className={`v3-rail-dropzone ${dropZoneHover === 'pinned' ? 'is-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropZoneHover !== 'pinned') setDropZoneHover('pinned');
                }}
                onDragLeave={() => {
                  if (dropZoneHover === 'pinned') setDropZoneHover(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropThreadOnShelf('pinned', e.dataTransfer.getData(THREAD_DRAG_MIME));
                }}
              >
                <PinIcon size={12} />
                <span>拖至此处置顶</span>
              </div>
            )}
            {isProtectedDrop(draggingItem, 'settled') ? (
              <div
                className="v3-rail-dropzone"
                aria-disabled="true"
                style={{ gridColumn: '1 / -1', height: 'auto' }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'none';
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropThreadOnShelf('settled', e.dataTransfer.getData(THREAD_DRAG_MIME));
                }}
              >
                <ResidentLifecycleHint />
              </div>
            ) : draggingItem.lifecycleState !== 'settled' ? (
              <div
                className={`v3-rail-dropzone ${dropZoneHover === 'settled' ? 'is-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropZoneHover !== 'settled') setDropZoneHover('settled');
                }}
                onDragLeave={() => {
                  if (dropZoneHover === 'settled') setDropZoneHover(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropThreadOnShelf('settled', e.dataTransfer.getData(THREAD_DRAG_MIME));
                }}
              >
                <CheckIcon size={12} />
                <span>拖至此处结案</span>
              </div>
            ) : (
              <div
                className={`v3-rail-dropzone ${dropZoneHover === 'active' ? 'is-over' : ''}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (dropZoneHover !== 'active') setDropZoneHover('active');
                }}
                onDragLeave={() => {
                  if (dropZoneHover === 'active') setDropZoneHover(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  handleDropThreadOnShelf('active', e.dataTransfer.getData(THREAD_DRAG_MIME));
                }}
              >
                <ReplyIcon size={12} />
                <span>拖至此处恢复活跃</span>
              </div>
            )}
          </div>
        )}
        {awaitingWorkspace ? (
          <div className="session-load" role={loadingSessions ? 'status' : 'alert'}>
            {loadingSessions ? '正在加载会话…' : sessionsError}
            {!loadingSessions && onRetrySessions && (
              <button type="button" onClick={retrySessions}>重新加载会话</button>
            )}
          </div>
        ) : mode === 'lifecycle' ? (
          lifecycleGroups.length === 0 ? (
            <div className="session-load" role="status">
              <span>
                {unifiedSessions.length === 0
                  ? '暂无会话。选择「新建会话」开始对话，或同步宿主机历史。'
                  : inboxOnly
                    ? '当前筛选范围内没有待处理会话。'
                    : '当前筛选条件下暂无匹配会话。'}
              </span>
              {hasClearableFilter && (
                <div>
                  <button
                    type="button"
                    className="v4-harness-clear-btn"
                    onClick={resetFilters}
                  >
                    清除筛选
                  </button>
                </div>
              )}
            </div>
          ) : (
            lifecycleGroups.map((sec) => {
              const isClosed = Boolean(collapsedSections[sec.key]);
              const nested = nestChildSessions(sec.rows);
              const droppableShelf: 'pinned' | 'active' | 'settled' | null =
                sec.key === 'pinned' || sec.key === 'active' || sec.key === 'settled' ? sec.key : null;

              return (
                <div key={sec.key} className={`v3-rail-section sec-${sec.key}`}>
                  <div
                    className={`v3-rail-section-bar ${droppableShelf && dropZoneHover === droppableShelf ? 'is-drop-target' : ''}`}
                    onDragOver={(e) => {
                      if (!droppableShelf || !draggingThreadKey) return;
                      e.preventDefault();
                      if (draggingItem && isProtectedDrop(draggingItem, droppableShelf)) {
                        e.dataTransfer.dropEffect = 'none';
                        setDropZoneHover(null);
                        return;
                      }
                      e.dataTransfer.dropEffect = 'move';
                      if (dropZoneHover !== droppableShelf) setDropZoneHover(droppableShelf);
                    }}
                    onDragLeave={() => {
                      if (droppableShelf && dropZoneHover === droppableShelf) setDropZoneHover(null);
                    }}
                    onDrop={(e) => {
                      if (!droppableShelf || !draggingThreadKey) return;
                      e.preventDefault();
                      handleDropThreadOnShelf(droppableShelf, e.dataTransfer.getData(THREAD_DRAG_MIME));
                    }}
                  >
                    <button
                      type="button"
                      className="v3-rail-section-head"
                      aria-expanded={!isClosed}
                      style={{ flex: 1 }}
                      onClick={() => toggleSection(sec.key)}
                    >
                      <ChevronRightIcon size={11} className={`v3-chev-svg ${!isClosed ? 'open' : ''}`} />
                      <span>{sec.label}</span>
                      <span className="v3-rail-section-count">{sec.rows.length}</span>
                    </button>
                  </div>
                  {!isClosed && (() => {
                    const baseLimit = sectionVisibleLimit[`lc:${sec.key}`] ?? 60;
                    const selIdx = nested.findIndex(
                      (n) => isSelected(n.root) || n.children.some((c) => isSelected(c)),
                    );
                    const effLimit = selIdx >= baseLimit ? selIdx + 1 : baseLimit;
                    const remaining = nested.length - effLimit;
                    return (
                      <>
                        {nested.slice(0, effLimit).map(renderNestedNode)}
                        {remaining > 0 && (
                          <button
                            type="button"
                            className="v4-sidebar-more-btn"
                            onClick={() =>
                              setSectionVisibleLimit((prev) => ({
                                ...prev,
                                [`lc:${sec.key}`]: effLimit + 60,
                              }))
                            }
                          >
                            显示更多会话（剩余 {remaining} 个）
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
              );
            })
          )
        ) : projectGroups.length === 0 && settledInProjectMode.length === 0 ? (
          <div className="session-load" role="status">
            <span>
              {hasClearableFilter
                ? '当前筛选条件下暂无匹配项目会话。'
                : '暂无项目。点击上方「新建项目」登记目录或点击「同步」。'}
            </span>
            {hasClearableFilter && (
              <div>
                <button
                  type="button"
                  className="v4-harness-clear-btn"
                  onClick={resetFilters}
                >
                  清除筛选
                </button>
              </div>
            )}
          </div>
        ) : (
          <>
          {projectGroups.map((grp) => {
            const key = `p:${grp.groupId}`;
            const isClosed = Boolean(collapsedSections[key]);
            const showPath = openProjectPath === key;
            const hostName = hostNames.get(grp.hostId) || grp.hostId;
            const repoPath = grp.repoPath;
            const nested = nestChildSessions(grp.rows);
            const isCurrent = grp.rows.some(isSelected);
            const host = grp.hostId && (projectHosts.get(grp.name)?.size ?? 0) > 1
              ? activeHosts.find((h) => h.id === grp.hostId)?.name ?? grp.hostId
              : null;
            const groupLabel = host ? `${grp.name} · ${host}` : grp.name;
            const runningCount = grp.rows.filter(
              (r) => r.status === 'running' || Boolean(r.activeWriting),
            ).length;
            return (
              <div
                key={key}
                className="v3-rail-section session-project"
                role="group"
                aria-label={groupLabel}
                data-current={isCurrent || undefined}
              >
                <div className="v3-rail-section-bar">
                  <button
                    type="button"
                    className="v3-rail-section-head"
                    aria-expanded={!isClosed}
                    style={{ flex: 1 }}
                    onClick={() => {
                      toggleSection(key);
                      if (grp.projectId) onFocusProject?.(grp.projectId);
                    }}
                    title={grp.repoPath ? `${groupLabel} · ${grp.repoPath}` : groupLabel}
                  >
                    <ChevronRightIcon size={12} className={`v3-chev-svg ${!isClosed ? 'open' : ''}`} />
                    <FolderIcon size={18} className="session-project-folder" />
                    <span className="session-project-name">
                      <bdi dir="auto">{grp.name}</bdi>
                      {host && <bdi className="session-project-host" dir="auto">{host}</bdi>}
                    </span>
                    {runningCount > 0 && (
                      <span
                        className="v3-spinner"
                        role="img"
                        aria-label={`${runningCount} 个会话运行中`}
                        title={`${runningCount} 个会话运行中`}
                      />
                    )}
                    <span className="v3-rail-section-count">
                      {grp.rows.length}<span className="cc-sr-only"> 个会话</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="v3-thread-action-btn v4-project-add-btn"
                    title={`在 ${groupLabel} 新建会话`}
                    aria-label={`在 ${groupLabel} 新建会话`}
                    onClick={() => {
                      if (onOpenNewTask) {
                        onOpenNewTask(grp.projectId);
                      } else {
                        onSelectSession({ kind: 'new', projectId: grp.projectId });
                      }
                      onCloseMobileDrawer?.();
                    }}
                  >
                    <PlusIcon size={16} />
                  </button>
                </div>
                <div className="cc-sidebar-project-meta">
                  <span className="cc-sidebar-project-host">{hostName}</span>
                  {repoPath && (
                    <button
                      type="button"
                      className="cc-sidebar-project-path-button"
                      aria-label={`查看 ${hostName} 上 ${grp.name} 的项目路径`}
                      aria-expanded={showPath}
                      onClick={() => setOpenProjectPath(showPath ? null : key)}
                    >
                      {showPath ? '收起路径' : '查看路径'}
                    </button>
                  )}
                </div>
                {showPath && repoPath && (
                  <div className="cc-sidebar-project-path">
                    <code>{repoPath}</code>
                    <button
                      type="button"
                      className="cc-sidebar-project-path-button"
                      onClick={() => {
                        void copyTextToClipboard(repoPath).then((ok) =>
                          flashSidebarFeedback(ok ? '已复制项目路径' : '复制失败，请检查剪贴板权限', ok ? 'info' : 'error'),
                        );
                      }}
                    >
                      复制路径
                    </button>
                  </div>
                )}
                {!isClosed &&
                  (grp.rows.length === 0 ? (
                    <button
                      type="button"
                      className="cc-proj-empty-cta"
                      onClick={() => {
                        if (onOpenNewTask) {
                          onOpenNewTask(grp.projectId);
                        } else {
                          onSelectSession({ kind: 'new', projectId: grp.projectId });
                        }
                        onCloseMobileDrawer?.();
                      }}
                    >
                      发起此项目的首个会话
                    </button>
                  ) : (() => {
                    const baseLimit = sectionVisibleLimit[key] ?? 40;
                    const selIdx = nested.findIndex(
                      (n) => isSelected(n.root) || n.children.some((c) => isSelected(c)),
                    );
                    const effLimit = selIdx >= baseLimit ? selIdx + 1 : baseLimit;
                    const remaining = nested.length - effLimit;
                    return (
                      <>
                        {nested.slice(0, effLimit).map(renderNestedNode)}
                        {remaining > 0 && (
                          <button
                            type="button"
                            className="v4-sidebar-more-btn"
                            onClick={() =>
                              setSectionVisibleLimit((prev) => ({
                                ...prev,
                                [key]: effLimit + 60,
                              }))
                            }
                          >
                            显示更多会话（剩余 {remaining} 个）
                          </button>
                        )}
                      </>
                    );
                  })())}
              </div>
            );
          })}
          {settledInProjectMode.length > 0 && (() => {
            const isClosed = Boolean(collapsedSections.settled);
            const nestedSettled = nestChildSessions(settledInProjectMode);
            const baseLimit = sectionVisibleLimit['p:__settled__'] ?? 60;
            const selIdx = nestedSettled.findIndex(
              (n) => isSelected(n.root) || n.children.some((c) => isSelected(c)),
            );
            const effLimit = selIdx >= baseLimit ? selIdx + 1 : baseLimit;
            const remaining = nestedSettled.length - effLimit;
            return (
              <div key="p:__settled__" className="v3-rail-section sec-settled">
                <div className="v3-rail-section-bar">
                  <button
                    type="button"
                    className="v3-rail-section-head"
                    aria-expanded={!isClosed}
                    style={{ flex: 1 }}
                    onClick={() => toggleSection('settled')}
                  >
                    <ChevronRightIcon size={11} className={`v3-chev-svg ${!isClosed ? 'open' : ''}`} />
                    <span>已结案</span>
                    <span className="v3-rail-section-count">{settledInProjectMode.length}</span>
                  </button>
                </div>
                {!isClosed && (
                  <>
                    {nestedSettled.slice(0, effLimit).map(renderNestedNode)}
                    {remaining > 0 && (
                      <button
                        type="button"
                        className="v4-sidebar-more-btn"
                        onClick={() =>
                          setSectionVisibleLimit((prev) => ({
                            ...prev,
                            'p:__settled__': effLimit + 60,
                          }))
                        }
                      >
                        显示更多已归档会话（剩余 {remaining} 个）
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          })()}
          </>
        )}
      </div>

      {hostPressure && (
        <button
          type="button"
          className="v3-pressure-pill"
          onClick={() => {
            onCloseMobileDrawer?.();
            setPressureOpen(true);
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}>
            <AlertCircleIcon size={13} style={{ flexShrink: 0 }} />
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {hostPressure.summary}
            </span>
          </span>
          <span style={{ textDecoration: 'underline', fontSize: 'var(--fs-num, 11.5px)', flexShrink: 0, whiteSpace: 'nowrap' }}>详情</span>
        </button>
      )}

      {footerSlot && <div className="session-footer">{footerSlot}</div>}

      {!collapsed && onWidthChange && (
        <div
          className="v3-sidebar-resizer"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="拖拽或使用方向键调整左侧会话轨宽度"
          aria-valuenow={width ?? 268}
          aria-valuemin={220}
          aria-valuemax={420}
          title={`拖拽调整宽度（向左拖过阈值可收起，快捷键 ${formatShortcutForOs('⌘B')}；方向键微调，Enter 恢复默认）`}
          onPointerDown={startSidebarResize}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            const cur = width ?? 268;
            if (e.key === 'ArrowLeft') {
              e.preventDefault();
              onWidthChange(Math.max(220, cur - 16));
            } else if (e.key === 'ArrowRight') {
              e.preventDefault();
              onWidthChange(Math.min(420, cur + 16));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              onWidthChange(268);
            }
          }}
        />
      )}

      {/* Desktop Right-Click Context Menu for Thread Rows (T3 Code Sidebar V2) */}
      {ctxMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={ctxMenuRef}
            role="menu"
            aria-label={`会话操作：${ctxMenu.item.title}`}
            className="v3-thread-ctx-menu"
            style={{
              left: ctxMenu.x,
              top: ctxMenu.y,
              width: 204,
              maxHeight: `calc(100dvh - ${ctxMenu.y + 8}px)`,
              overflowY: 'auto',
            }}
            onKeyDown={(e) =>
              handlePopupMenuKeyDown(
                e,
                ctxMenuRef.current,
                () => setCtxMenu(null),
                ctxTriggerRef.current,
              )
            }
          >
            {ctxMenu.item.isResident && <ResidentLifecycleHint />}
            {ctxMenu.item.projectId && (
              <button
                type="button"
                role="menuitem"
                className="v3-session-more-item"
                onClick={() => {
                  const pid = ctxMenu.item.projectId;
                  setCtxMenu(null);
                  if (onOpenNewTask) {
                    onOpenNewTask(pid);
                  } else {
                    onSelectSession({ kind: 'new', projectId: pid });
                  }
                }}
              >
                <PlusIcon size={13} />
                <span>在此项目新建会话</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="v3-session-more-item"
              {...residentLifecycleControls(ctxMenu.item, operations.has(ctxMenu.item.key)).pin}
              onClick={() => {
                const it = ctxMenu.item;
                setCtxMenu(null);
                onTogglePin(it);
              }}
            >
              <PinIcon size={13} filled={ctxMenu.item.pinned} />
              <span>{ctxMenu.item.pinned ? '取消置顶' : '置顶会话'}</span>
            </button>
            {onRenameSession && (
              <button
                type="button"
                role="menuitem"
                className="v3-session-more-item"
                onClick={() => {
                  const it = ctxMenu.item;
                  setCtxMenu(null);
                  startRename(it);
                }}
              >
                <EditPenIcon size={13} />
                <span>重命名会话</span>
                <span className="v3-kbd">F2</span>
              </button>
            )}
            {onSnoozeSession && ctxMenu.item.lifecycleState !== 'settled' && (
              <>
                {SNOOZE_PRESET_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    role="menuitem"
                    className="v3-session-more-item"
                    onClick={() => {
                      const it = ctxMenu.item;
                      setCtxMenu(null);
                      onSnoozeSession(it, opt.resolveUntilMs());
                    }}
                  >
                    <ClockIcon size={13} />
                    <span>{opt.menuLabel}</span>
                  </button>
                ))}
                {isSessionSnoozed(ctxMenu.item, nowMs) && (
                  <button
                    type="button"
                    role="menuitem"
                    className="v3-session-more-item"
                    onClick={() => {
                      const it = ctxMenu.item;
                      setCtxMenu(null);
                      onSnoozeSession(it, null);
                    }}
                  >
                    <ClockIcon size={13} />
                    <span>取消延后</span>
                  </button>
                )}
              </>
            )}
            {ctxMenu.item.lifecycleState !== 'settled' &&
              ctxMenu.item.kind === 'task' &&
              (ctxMenu.item.status === 'failed' || ctxMenu.item.status === 'cancelled') &&
              onRestartThread && (
                <button
                  type="button"
                  role="menuitem"
                  className="v3-session-more-item"
                  disabled={restartingKey === ctxMenu.item.key}
                  aria-label={`重启并恢复会话「${ctxMenu.item.title}」 · ${sessionIdentity(ctxMenu.item)}`}
                  onClick={() => {
                    const it = ctxMenu.item;
                    setCtxMenu(null);
                    runRestartThread(it);
                  }}
                >
                  <RefreshIcon size={13} />
                  <span>{restartingKey === ctxMenu.item.key ? '正在重启会话…' : '重启并恢复会话'}</span>
                </button>
              )}
            {(ctxMenu.item.task?.branchName || ctxMenu.item.external?.cwd) && (
              <button
                type="button"
                role="menuitem"
                className="v3-session-more-item"
                onClick={() => {
                  const isBranch = Boolean(ctxMenu.item.task?.branchName);
                  const val = ctxMenu.item.task?.branchName || ctxMenu.item.external?.cwd || '';
                  setCtxMenu(null);
                  if (val) {
                    void copyTextToClipboard(val).then((ok) => {
                      flashSidebarFeedback(
                        ok
                          ? isBranch
                            ? `已复制分支名：${val}`
                            : '已复制目录路径'
                          : '复制失败，请检查剪贴板权限',
                        ok ? 'info' : 'error',
                      );
                    });
                  }
                }}
              >
                <CopyIcon size={13} />
                <span>{ctxMenu.item.task?.branchName ? '复制分支名' : '复制目录路径'}</span>
              </button>
            )}
            <div className="v3-session-more-sep" />
            <button
              type="button"
              role="menuitem"
              className="v3-session-more-item"
              {...residentLifecycleControls(ctxMenu.item, operations.has(ctxMenu.item.key)).settle}
              onClick={() => {
                const it = ctxMenu.item;
                setCtxMenu(null);
                onToggleSettle(it);
              }}
            >
              {ctxMenu.item.lifecycleState === 'settled' ? <ReplyIcon size={13} /> : <CheckIcon size={13} />}
              <span>{ctxMenu.item.lifecycleState === 'settled' ? '恢复到活跃' : '结案归档 (Settle)'}</span>
            </button>
          </div>,
          document.body,
        )}

      {actionSheetItem &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={actionSheetBackdropRef}
            role="dialog"
            aria-modal="true"
            aria-label={`会话操作：${actionSheetItem.title}`}
            className="v3-mobile-sheet-backdrop"
            style={{ zIndex: 124 }}
            onClick={(e) => {
              if (e.target === e.currentTarget) setActionSheetKey(null);
            }}
          >
            <div ref={actionSheetPanelRef} tabIndex={-1} className="v3-thread-action-sheet">
              <div className="v3-thread-action-sheet-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="v3-thread-action-sheet-title">{actionSheetItem.title}</div>
                  <div className="v3-thread-action-sheet-sub mono">
                    {rowDetails(actionSheetItem)}
                  </div>
                </div>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭会话操作"
                  onClick={() => setActionSheetKey(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="v3-thread-action-sheet-list">
                {actionSheetItem.isResident && <ResidentLifecycleHint />}
                {actionSheetItem.projectId && (
                  <button
                    type="button"
                    className="v3-thread-action-sheet-row"
                    onClick={() => {
                      const pid = actionSheetItem.projectId;
                      setActionSheetKey(null);
                      if (onOpenNewTask) {
                        onOpenNewTask(pid);
                      } else {
                        onSelectSession({ kind: 'new', projectId: pid });
                      }
                    }}
                  >
                    <PlusIcon size={15} />
                    <span>在此项目新建会话</span>
                  </button>
                )}
                {onRenameSession && (
                  <button
                    type="button"
                    className="v3-thread-action-sheet-row"
                    onClick={() => {
                      const target = actionSheetItem;
                      setActionSheetKey(null);
                      startRename(target);
                    }}
                  >
                    <EditPenIcon size={15} />
                    <span>重命名会话</span>
                  </button>
                )}
                <button
                  type="button"
                  className="v3-thread-action-sheet-row"
                  {...residentLifecycleControls(actionSheetItem, operations.has(actionSheetItem.key)).pin}
                  onClick={() => {
                    onTogglePin(actionSheetItem);
                    setActionSheetKey(null);
                  }}
                >
                  <PinIcon size={15} filled={actionSheetItem.pinned} />
                  <span>{actionSheetItem.pinned ? '取消置顶' : '置顶会话'}</span>
                </button>
                {(actionSheetItem.task?.branchName || actionSheetItem.external?.cwd) && (
                  <button
                    type="button"
                    className="v3-thread-action-sheet-row"
                    onClick={() => {
                      const isBranch = Boolean(actionSheetItem.task?.branchName);
                      const val =
                        actionSheetItem.task?.branchName || actionSheetItem.external?.cwd || '';
                      setActionSheetKey(null);
                      if (val) {
                        void copyTextToClipboard(val).then((ok) => {
                          flashSidebarFeedback(
                            ok
                              ? isBranch
                                ? `已复制分支名：${val}`
                                : '已复制目录路径'
                              : '复制失败，请检查剪贴板权限',
                            ok ? 'info' : 'error',
                          );
                        });
                      }
                    }}
                  >
                    <CopyIcon size={15} />
                    <span>{actionSheetItem.task?.branchName ? '复制分支名' : '复制目录路径'}</span>
                  </button>
                )}
                {onSnoozeSession && actionSheetItem.lifecycleState !== 'settled' && (
                  <>
                    <div className="v3-thread-action-sheet-sep">延后提醒 Snooze（遇审批/异常自动唤醒）</div>
                    {SNOOZE_PRESET_OPTIONS.map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        className="v3-thread-action-sheet-row"
                        onClick={() => {
                          onSnoozeSession(actionSheetItem, opt.resolveUntilMs());
                          setActionSheetKey(null);
                        }}
                      >
                        <ClockIcon size={15} />
                        <span>{opt.sheetLabel}</span>
                      </button>
                    ))}
                    {isSessionSnoozed(actionSheetItem, nowMs) && (
                      <button
                        type="button"
                        className="v3-thread-action-sheet-row"
                        onClick={() => {
                          onSnoozeSession(actionSheetItem, null);
                          setActionSheetKey(null);
                        }}
                      >
                        <ClockIcon size={15} />
                        <span>取消延后</span>
                      </button>
                    )}
                  </>
                )}
                {actionSheetItem.lifecycleState !== 'settled' && actionSheetItem.kind === 'task' &&
                  (actionSheetItem.status === 'failed' || actionSheetItem.status === 'cancelled') &&
                  onRestartThread && (
                    <button
                      type="button"
                      className="v3-thread-action-sheet-row"
                      disabled={restartingKey === actionSheetItem.key}
                      aria-label={`重启并恢复会话「${actionSheetItem.title}」 · ${sessionIdentity(actionSheetItem)}`}
                      onClick={() => {
                        const target = actionSheetItem;
                        setActionSheetKey(null);
                        runRestartThread(target);
                      }}
                    >
                      <RefreshIcon size={15} />
                      <span>{restartingKey === actionSheetItem.key ? '正在重启会话…' : '重启并恢复会话'}</span>
                    </button>
                  )}
                <button
                  type="button"
                  className="v3-thread-action-sheet-row"
                  {...residentLifecycleControls(actionSheetItem, operations.has(actionSheetItem.key)).settle}
                  onClick={() => {
                    onToggleSettle(actionSheetItem);
                    setActionSheetKey(null);
                  }}
                >
                  {actionSheetItem.lifecycleState === 'settled' ? (
                    <ReplyIcon size={15} />
                  ) : (
                    <CheckIcon size={15} />
                  )}
                  <span>
                    {actionSheetItem.lifecycleState === 'settled' ? '恢复到活跃' : '结案 Settle'}
                  </span>
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}

      {pressureOpen &&
        hostPressure &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={pressureBackdropRef}
            role="dialog"
            aria-modal="true"
            aria-label={`宿主机资源告警 · ${hostPressure.hostName}`}
            className="v3-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setPressureOpen(false);
            }}
          >
            <div ref={pressureCardRef} tabIndex={-1} className="v3-modal-card" style={{ maxWidth: 460 }}>
              <div className="v3-modal-head">
                <strong style={{ fontSize: 'var(--fs-body, 14px)' }}>宿主机资源告警 · {hostPressure.hostName}</strong>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  title="关闭 (Esc)"
                  aria-label="关闭"
                  onClick={() => setPressureOpen(false)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div style={{ padding: 16, display: 'grid', gap: 12 }}>
                <div style={{ fontSize: 'var(--fs-meta, 12px)', color: 'var(--dim)' }}>
                  {hostPressure.memPct !== null && `内存占用 ${hostPressure.memPct}%`}
                  {hostPressure.memPct !== null && hostPressure.freeGb !== null ? ' · ' : ''}
                  {hostPressure.freeGb !== null && `可用磁盘 ${hostPressure.freeGb} GB`}
                  。建议结案闲置会话或清理旧 Worktree 以避免宿主机卡顿。
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setPressureDismissedUntil(Date.now() + 60 * 60 * 1000);
                      setPressureOpen(false);
                    }}
                  >
                    1 小时内忽略
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => setPressureOpen(false)}>
                    知道了
                  </Button>
                </div>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
}
