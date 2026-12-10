import type { HarnessKind } from '@cc-agent/protocol';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  CommandIcon,
  EditPenIcon,
  LayersIcon,
  MoreHorizontalIcon,
  PinIcon,
  PlusIcon,
  RefreshIcon,
  ReplyIcon,
  SearchIcon,
} from '../../components/ui/icons';
import { Button } from '../../components/ui/primitives';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isFinePointerDevice,
  useBackDismiss,
  useIsMobileTouch,
} from '../../lib/mobileTouch';
import {
  projectsApi,
  type HostItem,
  type ProjectItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import {
  countSessionsByHarness,
  formatSessionCountBadge,
  formatShortTime,
  nestChildSessions,
  partitionLifecycleBuckets,
  SIDEBAR_HARNESS_OPTIONS,
  type NestedSessionNode,
  type UnifiedSessionItem,
  type WorkbenchSelection,
} from './sessionGrouping';

const HARNESS_SHORT: Record<HarnessKind, { label: string; cls: string }> = {
  codex: { label: 'CODEX', cls: 'co' },
  claude: { label: 'CLAUDE', cls: 'cl' },
  droid: { label: 'DROID', cls: 'dr' },
  antigravity: { label: 'AGY', cls: 'an' },
  pty: { label: 'PTY', cls: 'co' },
};

export interface ThreadSidebarProps {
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
  selection: WorkbenchSelection;
  syncing?: boolean;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onTogglePin: (item: UnifiedSessionItem) => void;
  onToggleSettle: (item: UnifiedSessionItem) => void;
  onRenameSession?: (item: UnifiedSessionItem, nextTitle: string) => void;
  onSnoozeSession?: (item: UnifiedSessionItem, untilMs: number | null) => void;
  onBatchSettleCompleted?: (items: UnifiedSessionItem[]) => void;
  onDropFilesOnSession?: (item: UnifiedSessionItem, files: File[]) => void;
  onRestartThread?: (item: UnifiedSessionItem) => void;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenJumpPalette?: () => void;
  onCloseMobileDrawer?: () => void;
  headerSlot?: ReactNode;
  footerSlot?: ReactNode;
}

function nextMorning9AmMs(): number {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

export function ThreadSidebar({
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
  onOpenJumpPalette,
  onCloseMobileDrawer,
  headerSlot,
  footerSlot,
}: ThreadSidebarProps) {
  const [mode, setMode] = useState<'lifecycle' | 'project'>('lifecycle');
  const [query, setQuery] = useState('');
  const [harnessFilter, setHarnessFilter] = useState<HarnessKind | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({
    settled: true,
    snoozed: true,
  });
  const [expandedChildren, setExpandedChildren] = useState<Record<string, boolean>>({});
  const [sectionVisibleLimit, setSectionVisibleLimit] = useState<Record<string, number>>({});
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameSkipBlurRef = useRef(false);
  const [snoozeMenuKey, setSnoozeMenuKey] = useState<string | null>(null);
  const [dragOverKey, setDragOverKey] = useState<string | null>(null);
  const [showAddProj, setShowAddProj] = useState(false);
  const [newProjName, setNewProjName] = useState('');
  const [newProjPath, setNewProjPath] = useState('');
  const [addProjBusy, setAddProjBusy] = useState(false);
  const [pressureOpen, setPressureOpen] = useState(false);
  const [pressureDismissedUntil, setPressureDismissedUntil] = useState(0);
  const [actionSheetItem, setActionSheetItem] = useState<UnifiedSessionItem | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const actionSheetBackdropRef = useRef<HTMLDivElement | null>(null);
  const actionSheetPanelRef = useRef<HTMLDivElement | null>(null);
  const rowLongPressTimerRef = useRef<number | null>(null);
  const rowLongPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const rowLongPressFiredRef = useRef(false);
  const isMobileTouch = useIsMobileTouch(860);
  const batchSettleConfirm = useConfirmArm(3500);

  useBackDismiss(Boolean(actionSheetItem), () => setActionSheetItem(null), 'thread-action-sheet');
  useBackDismiss(pressureOpen, () => setPressureOpen(false), 'host-pressure-modal');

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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setActionSheetItem(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      for (const fn of cleanups) fn();
    };
  }, [actionSheetItem]);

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
      setActionSheetItem(item);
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

  useEffect(() => {
    if (!snoozeMenuKey) return;
    const onDown = () => setSnoozeMenuKey(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setSnoozeMenuKey(null);
      }
    };
    window.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [snoozeMenuKey]);

  const activeHosts = useMemo(() => hosts.filter((h) => !h.revokedAt), [hosts]);

  const baseFiltered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return unifiedSessions.filter((item) => {
      if (hostFilterId && item.hostId !== hostFilterId) return false;
      if (!q) return true;
      const hay = `${item.title} ${item.projectLabel} ${item.subtitle} ${item.harness} ${item.external?.cwd ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [unifiedSessions, hostFilterId, query]);

  const harnessCounts = useMemo(
    () => countSessionsByHarness(baseFiltered),
    [baseFiltered],
  );

  const filtered = useMemo(() => {
    if (!harnessFilter) return baseFiltered;
    return baseFiltered.filter((item) => item.harness === harnessFilter);
  }, [baseFiltered, harnessFilter]);

  const lifecycleGroups = useMemo(
    () => partitionLifecycleBuckets(filtered, nowMs),
    [filtered, nowMs],
  );

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { groupId: string; projectId: string | null; name: string; repoPath?: string; rows: UnifiedSessionItem[] }
    >();
    const q = query.trim().toLowerCase();

    for (const p of projects) {
      if (hostFilterId && p.hostId !== hostFilterId) continue;
      map.set(p.id, {
        groupId: p.id,
        projectId: p.id,
        name: p.name,
        repoPath: p.repoPath,
        rows: [],
      });
    }

    for (const item of filtered) {
      const gid = item.projectId ?? `label:${item.projectLabel}`;
      let grp = map.get(gid);
      if (!grp) {
        grp = {
          groupId: gid,
          projectId: item.projectId,
          name: item.projectLabel,
          repoPath: item.external?.cwd ?? undefined,
          rows: [],
        };
        map.set(gid, grp);
      }
      grp.rows.push(item);
    }

    const list = Array.from(map.values()).filter((g) => {
      if (harnessFilter && g.rows.length === 0) return false;
      if (!q) return true;
      return g.rows.length > 0 || g.name.toLowerCase().includes(q);
    });
    for (const grp of list) {
      grp.rows.sort((a, b) => {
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
        const aFallback = a.groupId === 'label:默认工作区';
        const bFallback = b.groupId === 'label:默认工作区';
        if (aFallback !== bFallback) return aFallback ? 1 : -1;
        const aLatest = latestMsOf(a.rows);
        const bLatest = latestMsOf(b.rows);
        if (bLatest !== aLatest) return bLatest - aLatest;
        if (b.rows.length !== a.rows.length) return b.rows.length - a.rows.length;
      }
      return a.name.localeCompare(b.name);
    });
    return list;
  }, [projects, filtered, hostFilterId, query, harnessFilter]);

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

  function toggleSection(key: string) {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  function isSelected(item: UnifiedSessionItem): boolean {
    if (item.kind === 'task' && selection.kind === 'task') return selection.id === item.id;
    if (item.kind === 'external' && selection.kind === 'external') return selection.id === item.id;
    return false;
  }

  function handleSelect(item: UnifiedSessionItem) {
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

  function startSidebarResize(e: React.MouseEvent) {
    if (!onWidthChange) return;
    e.preventDefault();
    const startX = e.clientX;
    const startW = width ?? 268;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: MouseEvent) => {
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
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', cleanup);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', cleanup);
  }

  async function handleQuickAddProject(e: FormEvent) {
    e.preventDefault();
    if (!currentHost || !newProjName.trim() || !newProjPath.trim()) return;
    setAddProjBusy(true);
    try {
      const created = await projectsApi.create({
        hostId: currentHost.id,
        name: newProjName.trim(),
        repoPath: newProjPath.trim(),
      });
      onProjectCreated?.(created);
      setNewProjName('');
      setNewProjPath('');
      setShowAddProj(false);
    } catch {
      // ignore inline failure
    } finally {
      setAddProjBusy(false);
    }
  }

  function renderGlyph(item: UnifiedSessionItem) {
    if (item.status === 'running' || item.activeWriting) {
      return <span className="v3-spinner" title="运行中" />;
    }
    if (item.status === 'waiting_approval' || item.status === 'plan_review') {
      return (
        <span className="v3-glyph-q" title="待确认 / 待审批">
          ?
        </span>
      );
    }
    if (item.status === 'failed') {
      return <span className="cc-dot cc-dot-red" title="失败" />;
    }
    if (item.status === 'completed' || item.status === 'review') {
      return <span className="cc-dot cc-dot-online" title="已完成" />;
    }
    return <span className="cc-dot cc-dot-offline" title="空闲" />;
  }

  function renderSingleRow(item: UnifiedSessionItem, isChild = false) {
    const selected = isSelected(item);
    const hTag = HARNESS_SHORT[item.harness] ?? HARNESS_SHORT.codex;
    const isSettled = item.lifecycleState === 'settled';
    const isSnoozed = item.snoozedUntil != null && (item.snoozedUntil === 0 || item.snoozedUntil > nowMs);
    const wtProg = item.kind === 'task' ? worktreeProgressByTask[item.id] : undefined;
    const showWtProgress = Boolean(wtProg && wtProg.phase !== 'ready');
    const showRestart =
      item.kind === 'task' && (item.status === 'failed' || item.status === 'cancelled');
    const isRenaming = renamingKey === item.key;
    const isDragTarget = dragOverKey === item.key;
    const isRunningRow = item.status === 'running' || Boolean(item.activeWriting);
    const isAttentionRow =
      item.status === 'waiting_approval' ||
      item.status === 'failed' ||
      Boolean(wtProg?.requiresApproval);
    const isIdleRow = !isRunningRow && !isAttentionRow && !item.unread && !selected;

    return (
      <div
        key={item.key}
        role="button"
        tabIndex={0}
        className={`v3-thread-row ${selected ? 'selected' : ''} ${item.unread ? 'unread' : ''} ${isRunningRow ? 'is-running' : ''} ${isAttentionRow ? 'is-attention' : ''} ${isIdleRow ? 'is-idle' : ''} ${isSettled ? 'receded' : ''} ${isChild ? 'is-child' : ''} ${isDragTarget ? 'drag-file-target' : ''}`}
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
          }
        }}
        onDoubleClick={(e) => {
          if (!onRenameSession) return;
          if (typeof window !== 'undefined' && window.matchMedia?.('(hover: none)').matches) {
            return;
          }
          e.stopPropagation();
          startRename(item);
        }}
        onKeyDown={(e) => {
          if (isRenaming) return;
          if (e.key === 'F2' && onRenameSession) {
            e.preventDefault();
            startRename(item);
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleSelect(item);
          }
        }}
        onDragOver={(e) => {
          if (!onDropFilesOnSession || !e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          e.stopPropagation();
          if (dragOverKey !== item.key) setDragOverKey(item.key);
        }}
        onDragLeave={() => {
          if (dragOverKey === item.key) setDragOverKey(null);
        }}
        onDrop={(e) => {
          if (!onDropFilesOnSession) return;
          const files = Array.from(e.dataTransfer.files ?? []);
          setDragOverKey(null);
          if (files.length === 0) return;
          e.preventDefault();
          e.stopPropagation();
          onDropFilesOnSession(item, files);
          onCloseMobileDrawer?.();
        }}
        title={isDragTarget ? `松手将文件附加到「${item.title}」` : item.title}
      >
        <div className="v3-thread-glyph">{renderGlyph(item)}</div>
        <div className="v3-thread-body">
          <div className="v3-thread-top">
            {isRenaming ? (
              <input
                ref={renameInputRef}
                className="v3-thread-rename-input"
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
              <span className="v3-thread-title">{item.title}</span>
            )}
            <span className="v3-thread-time">{formatShortTime(item.updatedAt)}</span>
          </div>
          <div className="v3-thread-sub">
            <span className={`cc-htag ${hTag.cls}`}>{hTag.label}</span>
            {item.role && <span className="v3-origin-tag">{item.role}</span>}
            <span className="v3-thread-project">
              {item.projectLabel}
              {item.task?.branchName ? ` · ${item.task.branchName}` : ''}
            </span>
            {item.originKind === 'external_local' && (
              <span className="v3-origin-tag">本地续聊</span>
            )}
            {showRestart && onRestartThread && (
              <button
                type="button"
                className="v3-restart-chip"
                onClick={(e) => {
                  e.stopPropagation();
                  onRestartThread(item);
                }}
              >
                Restart
              </button>
            )}
          </div>
          {showWtProgress && wtProg && (
            <div className="v3-wt-progress">
              <div className="v3-wt-progress-text">
                {wtProg.requiresApproval ? '需确认 Setup 脚本' : wtProg.message}
              </div>
              <div className="v3-wt-progress-track">
                <div
                  className={`v3-wt-progress-bar ${wtProg.requiresApproval ? 'warn' : ''}`}
                  style={{ width: `${Math.min(100, Math.max(12, wtProg.percent ?? 40))}%` }}
                />
              </div>
            </div>
          )}
        </div>
        {!isRenaming && (
          <>
            <button
              type="button"
              className="v3-thread-touch-more-btn"
              aria-label={`操作会话「${item.title}」`}
              title="会话操作（重命名 / 置顶 / 延后 / 结案）"
              onClick={(e) => {
                e.stopPropagation();
                setActionSheetItem(item);
              }}
            >
              <MoreHorizontalIcon size={15} />
            </button>
            <div className={`v3-thread-actions ${snoozeMenuKey === item.key ? 'open' : ''}`}>
            {onRenameSession && (
              <button
                type="button"
                className="v3-thread-action-btn"
                title="重命名 (双击或 F2)"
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
              onClick={(e) => {
                e.stopPropagation();
                onTogglePin(item);
              }}
            >
              <PinIcon size={11} filled={item.pinned} />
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
                  onClick={() => setSnoozeMenuKey((cur) => (cur === item.key ? null : item.key))}
                >
                  <ClockIcon size={11} />
                </button>
                {snoozeMenuKey === item.key && (
                  <div className="v3-snooze-menu" role="menu">
                    <button
                      type="button"
                      onClick={() => {
                        onSnoozeSession(item, Date.now() + 60 * 60 * 1000);
                        setSnoozeMenuKey(null);
                      }}
                    >
                      延后 1 小时
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onSnoozeSession(item, nextMorning9AmMs());
                        setSnoozeMenuKey(null);
                      }}
                    >
                      明天 09:00
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onSnoozeSession(item, 0);
                        setSnoozeMenuKey(null);
                      }}
                    >
                      无限期延后
                    </button>
                    {isSnoozed && (
                      <button
                        type="button"
                        onClick={() => {
                          onSnoozeSession(item, null);
                          setSnoozeMenuKey(null);
                        }}
                      >
                        取消延后
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              className="v3-thread-action-btn"
              title={isSettled ? '恢复到活跃' : '结案 Settle (5s 可 ⌘Z 撤销)'}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSettle(item);
              }}
            >
              {isSettled ? <ReplyIcon size={11} /> : <CheckIcon size={11} />}
            </button>
          </div>
          </>
        )}
      </div>
    );
  }

  function renderNestedNode(node: NestedSessionNode) {
    const childOpen = Boolean(expandedChildren[node.root.key]);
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
                setExpandedChildren((prev) => ({ ...prev, [node.root.key]: !prev[node.root.key] }))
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

  return (
    <aside
      data-workspace-area="sidebar"
      className={`v3-sidebar ${collapsed ? 'collapsed' : ''}`}
      style={!collapsed && width ? { width } : undefined}
      aria-label="会话列表"
    >
      {headerSlot && <div className="v4-sidebar-header-slot">{headerSlot}</div>}
      <div className="v3-sidebar-controls">
        <div style={{ display: 'flex', gap: 5 }}>
          <div className="v3-search-box" style={{ flex: 1 }}>
            <SearchIcon size={12} style={{ color: 'var(--quiet)', flexShrink: 0 }} />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选会话、项目或分支…"
            />
            {query.trim().length > 0 && (
              <button
                type="button"
                className="v4-search-clear-btn"
                title="清空筛选"
                aria-label="清空筛选"
                onClick={() => setQuery('')}
              >
                ×
              </button>
            )}
            {onOpenJumpPalette && (
              <button
                type="button"
                className="v4-search-jump-kbd"
                onClick={onOpenJumpPalette}
                title="全局快速跳转会话、工作区文件 (⌘P) 或命令 (⌘J)"
                aria-label="快速跳转会话、文件或命令"
              >
                {isMobileTouch ? <CommandIcon size={13} /> : '⌘J'}
              </button>
            )}
          </div>
          <button
            type="button"
            className="v3-pill v4-sidebar-add-proj-btn"
            title="登记宿主机本地项目目录"
            aria-label="登记宿主机本地项目目录"
            onClick={() => setShowAddProj((v) => !v)}
          >
            <PlusIcon size={13} />
          </button>
        </div>

        {activeHosts.length > 1 && onChangeHostFilter && (
          <div className="v3-sidebar-host-filter" role="group" aria-label="按宿主机筛选">
            <button
              type="button"
              className={`v3-host-filter-chip ${!hostFilterId ? 'active' : ''}`}
              onClick={() => onChangeHostFilter(null)}
            >
              全部主机
            </button>
            {activeHosts.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`v3-host-filter-chip ${hostFilterId === h.id ? 'active' : ''}`}
                title={`${h.name} (${h.online ? '在线' : '离线'})`}
                onClick={() => onChangeHostFilter(hostFilterId === h.id ? null : h.id)}
              >
                <span className={`cc-dot ${h.online ? 'cc-dot-online' : 'cc-dot-offline'}`} />
                <span>{h.name}</span>
              </button>
            ))}
          </div>
        )}

        {showAddProj && (
          <form onSubmit={handleQuickAddProject} className="cc-rail-add-form">
            <input
              className="cc-input"
              style={{ height: 28, fontSize: 12 }}
              required
              value={newProjName}
              onChange={(e) => setNewProjName(e.target.value)}
              placeholder="项目名称（如 my-app）"
            />
            <input
              className="cc-input mono"
              style={{ height: 28, fontSize: 11.5 }}
              required
              value={newProjPath}
              onChange={(e) => setNewProjPath(e.target.value)}
              placeholder={currentHost?.cloneRoot ? `${currentHost.cloneRoot}/my-app` : 'E:/githome/my-app'}
            />
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
              <Button type="button" size="sm" variant="ghost" onClick={() => setShowAddProj(false)}>
                取消
              </Button>
              <Button type="submit" size="sm" variant="primary" disabled={addProjBusy}>
                登记
              </Button>
            </div>
          </form>
        )}

        <div
          className="v4-harness-filter"
          role="group"
          aria-label="按 Harness 筛选会话"
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.currentTarget.scrollWidth > e.currentTarget.clientWidth) {
              e.currentTarget.scrollLeft += e.deltaY;
            }
          }}
        >
          <button
            type="button"
            className={`v4-harness-chip ${harnessFilter === null ? 'active' : ''}`}
            aria-pressed={harnessFilter === null}
            title={`全部会话（共 ${harnessCounts.total} 个）`}
            onClick={() => setHarnessFilter(null)}
          >
            <span>全部</span>
            <span className="v4-harness-count mono">
              {formatSessionCountBadge(harnessCounts.total)}
            </span>
          </button>
          {SIDEBAR_HARNESS_OPTIONS.filter(
            (opt) =>
              opt.alwaysShow ||
              harnessCounts.byHarness[opt.harness] > 0 ||
              harnessFilter === opt.harness,
          ).map((opt) => {
            const rawCount = harnessCounts.byHarness[opt.harness] ?? 0;
            const isActive = harnessFilter === opt.harness;
            return (
              <button
                key={opt.harness}
                type="button"
                className={`v4-harness-chip h-${opt.cls} ${isActive ? 'active' : ''} ${rawCount === 0 && !isActive ? 'is-zero' : ''}`}
                aria-pressed={isActive}
                title={`${opt.label}（共 ${rawCount} 个会话）`}
                onClick={() => setHarnessFilter((cur) => (cur === opt.harness ? null : opt.harness))}
              >
                <span className={`v4-harness-dot ${opt.cls}`} aria-hidden="true" />
                <span>{opt.label}</span>
                <span className="v4-harness-count mono">{formatSessionCountBadge(rawCount)}</span>
              </button>
            );
          })}
        </div>

        <div className="v3-seg-row">
          <div className="v3-segmented" role="tablist">
            <button
              type="button"
              className={mode === 'lifecycle' ? 'active' : ''}
              onClick={() => setMode('lifecycle')}
            >
              生命周期
            </button>
            <button
              type="button"
              className={mode === 'project' ? 'active' : ''}
              onClick={() => setMode('project')}
            >
              按项目分组
            </button>
          </div>
          {onDiscoverProjects && (
            <button
              type="button"
              className="v3-pill v4-sidebar-sync-btn"
              disabled={syncing || !currentHost?.online}
              onClick={onDiscoverProjects}
              title="同步宿主机项目与本地 CLI 历史"
            >
              <RefreshIcon size={11} />
              <span>{syncing ? '同步中…' : '同步'}</span>
            </button>
          )}
        </div>
      </div>

      <div
        className="v3-sidebar-scroll"
        onScroll={() => {
          if (snoozeMenuKey) setSnoozeMenuKey(null);
        }}
      >
        {mode === 'lifecycle' ? (
          lifecycleGroups.length === 0 ? (
            <div style={{ padding: '16px 8px', color: 'var(--quiet)', fontSize: 12, display: 'grid', gap: 8 }}>
              <span>
                {harnessFilter || query.trim()
                  ? '当前筛选条件下暂无匹配会话。'
                  : '暂无匹配会话。点击右上角「+ 新建会话」或点击「同步」扫描宿主机。'}
              </span>
              {(harnessFilter || query.trim()) && (
                <div>
                  <button
                    type="button"
                    className="v4-harness-clear-btn"
                    onClick={() => {
                      setHarnessFilter(null);
                      setQuery('');
                    }}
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
              const completedInActive =
                sec.key === 'active'
                  ? sec.rows.filter((r) => r.status === 'completed' || r.status === 'review')
                  : [];

              return (
                <div key={sec.key} className={`v3-rail-section sec-${sec.key}`}>
                  <div className="v3-rail-section-bar">
                    <button
                      type="button"
                      className="v3-rail-section-head"
                      style={{ flex: 1 }}
                      onClick={() => toggleSection(sec.key)}
                    >
                      <ChevronRightIcon size={11} className={`v3-chev-svg ${!isClosed ? 'open' : ''}`} />
                      <span>{sec.label}</span>
                      <span className="v3-rail-section-count">{sec.rows.length}</span>
                    </button>
                    {completedInActive.length > 0 && onBatchSettleCompleted && (
                      <button
                        type="button"
                        className={`v3-rail-batch-btn ${batchSettleConfirm.armed ? 'v3-inline-confirm-danger' : ''}`}
                        title={`将 ${completedInActive.length} 条已完成会话一键结案（5s 可 ⌘Z 撤销）`}
                        onClick={() => {
                          if (!isFinePointerDevice()) {
                            batchSettleConfirm.trigger(() => onBatchSettleCompleted(completedInActive));
                          } else {
                            onBatchSettleCompleted(completedInActive);
                          }
                        }}
                      >
                        {batchSettleConfirm.armed
                          ? `确认清理 (${completedInActive.length})？`
                          : '清理已完成'}
                      </button>
                    )}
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
        ) : projectGroups.length === 0 ? (
          <div style={{ padding: '16px 8px', color: 'var(--quiet)', fontSize: 12, display: 'grid', gap: 8 }}>
            <span>
              {harnessFilter || query.trim()
                ? '当前筛选条件下暂无匹配项目会话。'
                : '暂无项目。点击上方「+」登记目录或点击「同步」。'}
            </span>
            {(harnessFilter || query.trim()) && (
              <div>
                <button
                  type="button"
                  className="v4-harness-clear-btn"
                  onClick={() => {
                    setHarnessFilter(null);
                    setQuery('');
                  }}
                >
                  清除筛选
                </button>
              </div>
            )}
          </div>
        ) : (
          projectGroups.map((grp) => {
            const key = `p:${grp.groupId}`;
            const isClosed = Boolean(collapsedSections[key]);
            const nested = nestChildSessions(grp.rows);
            const runningCount = grp.rows.filter(
              (r) => r.status === 'running' || Boolean(r.activeWriting),
            ).length;
            return (
              <div key={key} className="v3-rail-section">
                <div className="v3-rail-section-bar">
                  <button
                    type="button"
                    className="v3-rail-section-head"
                    style={{ flex: 1 }}
                    onClick={() => {
                      toggleSection(key);
                      if (grp.projectId) onFocusProject?.(grp.projectId);
                    }}
                    title={grp.repoPath || grp.name}
                  >
                    <ChevronRightIcon size={11} className={`v3-chev-svg ${!isClosed ? 'open' : ''}`} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {grp.name}
                    </span>
                    {runningCount > 0 && (
                      <span
                        className="v3-spinner"
                        style={{ width: 10, height: 10 }}
                        title={`${runningCount} 个会话运行中`}
                      />
                    )}
                    <span className="v3-rail-section-count">{grp.rows.length}</span>
                  </button>
                  <button
                    type="button"
                    className="v3-thread-action-btn v4-project-add-btn"
                    title={`在 ${grp.name} 新建会话`}
                    aria-label={`在 ${grp.name} 新建会话`}
                    onClick={() => {
                      onSelectSession({ kind: 'new', projectId: grp.projectId });
                      onCloseMobileDrawer?.();
                    }}
                  >
                    <PlusIcon size={12} />
                  </button>
                </div>
                {!isClosed &&
                  (grp.rows.length === 0 ? (
                    <button
                      type="button"
                      className="cc-proj-empty-cta"
                      onClick={() => {
                        onSelectSession({ kind: 'new', projectId: grp.projectId });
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
          })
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
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
            <AlertCircleIcon size={13} />
            <span>{hostPressure.summary}</span>
          </span>
          <span style={{ textDecoration: 'underline', fontSize: 11 }}>详情</span>
        </button>
      )}

      {footerSlot && <div className="v4-sidebar-footer-slot">{footerSlot}</div>}

      {!collapsed && onWidthChange && (
        <div
          className="v3-sidebar-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-label="拖拽调整左侧会话轨宽度"
          title="拖拽调整宽度（向左拖过阈值可收起，快捷键 ⌘B）"
          onMouseDown={startSidebarResize}
        />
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
              if (e.target === e.currentTarget) setActionSheetItem(null);
            }}
          >
            <div ref={actionSheetPanelRef} className="v3-thread-action-sheet">
              <div className="v3-thread-action-sheet-head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="v3-thread-action-sheet-title">{actionSheetItem.title}</div>
                  <div className="v3-thread-action-sheet-sub mono">
                    {actionSheetItem.projectLabel} · {actionSheetItem.harness.toUpperCase()}
                  </div>
                </div>
                <button
                  type="button"
                  className="v3-modal-close-btn"
                  aria-label="关闭会话操作"
                  onClick={() => setActionSheetItem(null)}
                >
                  <CloseIcon size={15} />
                </button>
              </div>
              <div className="v3-thread-action-sheet-list">
                {onRenameSession && (
                  <button
                    type="button"
                    className="v3-thread-action-sheet-row"
                    onClick={() => {
                      const target = actionSheetItem;
                      setActionSheetItem(null);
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
                  onClick={() => {
                    onTogglePin(actionSheetItem);
                    setActionSheetItem(null);
                  }}
                >
                  <PinIcon size={15} filled={actionSheetItem.pinned} />
                  <span>{actionSheetItem.pinned ? '取消置顶' : '置顶会话'}</span>
                </button>
                {onSnoozeSession && actionSheetItem.lifecycleState !== 'settled' && (
                  <>
                    <div className="v3-thread-action-sheet-sep">延后提醒 Snooze（遇审批/异常自动唤醒）</div>
                    <button
                      type="button"
                      className="v3-thread-action-sheet-row"
                      onClick={() => {
                        onSnoozeSession(actionSheetItem, Date.now() + 60 * 60 * 1000);
                        setActionSheetItem(null);
                      }}
                    >
                      <ClockIcon size={15} />
                      <span>延后 1 小时</span>
                    </button>
                    <button
                      type="button"
                      className="v3-thread-action-sheet-row"
                      onClick={() => {
                        onSnoozeSession(actionSheetItem, nextMorning9AmMs());
                        setActionSheetItem(null);
                      }}
                    >
                      <ClockIcon size={15} />
                      <span>延后至明天 09:00</span>
                    </button>
                    <button
                      type="button"
                      className="v3-thread-action-sheet-row"
                      onClick={() => {
                        onSnoozeSession(actionSheetItem, 0);
                        setActionSheetItem(null);
                      }}
                    >
                      <ClockIcon size={15} />
                      <span>无限期延后</span>
                    </button>
                    {actionSheetItem.snoozedUntil != null &&
                      (actionSheetItem.snoozedUntil === 0 || actionSheetItem.snoozedUntil > nowMs) && (
                        <button
                          type="button"
                          className="v3-thread-action-sheet-row"
                          onClick={() => {
                            onSnoozeSession(actionSheetItem, null);
                            setActionSheetItem(null);
                          }}
                        >
                          <ClockIcon size={15} />
                          <span>取消延后</span>
                        </button>
                      )}
                  </>
                )}
                {actionSheetItem.kind === 'task' &&
                  (actionSheetItem.status === 'failed' || actionSheetItem.status === 'cancelled') &&
                  onRestartThread && (
                    <button
                      type="button"
                      className="v3-thread-action-sheet-row"
                      onClick={() => {
                        onRestartThread(actionSheetItem);
                        setActionSheetItem(null);
                        onCloseMobileDrawer?.();
                      }}
                    >
                      <RefreshIcon size={15} />
                      <span>重启并恢复会话</span>
                    </button>
                  )}
                <button
                  type="button"
                  className="v3-thread-action-sheet-row"
                  onClick={() => {
                    onToggleSettle(actionSheetItem);
                    setActionSheetItem(null);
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
            role="dialog"
            aria-modal="true"
            aria-label={`宿主机资源告警 · ${hostPressure.hostName}`}
            className="v3-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) setPressureOpen(false);
            }}
          >
            <div className="v3-modal-card" style={{ maxWidth: 460 }}>
              <div className="v3-modal-head">
                <strong style={{ fontSize: 13.5 }}>宿主机资源告警 · {hostPressure.hostName}</strong>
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
                <div style={{ fontSize: 12.5, color: 'var(--dim)' }}>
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
