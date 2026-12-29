import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type QuotaStateItem,
  type WorktreeSetupProgressItem,
} from '../../lib/api';
import { formatQuotaRemainingWithUsed, selectHostQuotaOverviewRows } from '../../lib/quotaDisplay';
import {
  THEME_PRESETS,
  getThemePresetDefinition,
  isDharmaLightTheme,
  type ThemePreset,
} from '../../lib/theme';
import {
  attachBackdropTouchLock,
  attachTouchScrollGuard,
  isCoarsePointerDevice,
  useBackDismiss,
  VISUAL_VIEWPORT_EVENT,
} from '../../lib/mobileTouch';
import { formatShortcutForOs } from '../../lib/shortcuts';
import { hasVisibleChildPopover, isTopmostModalContainer } from '../../lib/useModalFocus';
import { ConfirmModal, hasActiveConfirmArm } from '../ui/ConfirmArm';
import type { ModelTpsSnapshot } from '../../lib/modelTps';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { ThreadSidebar } from '../../features/workbench/ThreadSidebar';
import type {
  UnifiedSessionItem,
  WorkbenchSelection,
} from '../../features/workbench/sessionGrouping';
import {
  ActivityIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  CloseIcon,
  CommandIcon,
  ContrastIcon,
  FolderIcon,
  KanbanIcon,
  MenuIcon,
  MoonIcon,
  NewChatIcon,
  RefreshIcon,
  SearchIcon,
  ServerIcon,
  SettingsIcon,
  ShieldAlertIcon,
  SidebarIcon,
  SunIcon,
  WorkflowIcon,
  ZapIcon,
} from '../ui/icons';
import { DesktopTooltipLayer } from '../ui/IconFirst';

const SIDEBAR_WIDTH_KEY = 'cc_sidebar_w_v3';

function loadSavedSidebarWidth(): number {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_KEY);
    const n = raw ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 220 && n <= 420) return Math.round(n);
  } catch {
    // ignore
  }
  return 268;
}

interface AppShellProps {
  user: AuthUser;
  theme: 'dark' | 'light';
  themePreset?: ThemePreset;
  wsSnapshot: WsPhaseSnapshot;
  hosts: HostItem[];
  projects: ProjectItem[];
  unifiedSessions: UnifiedSessionItem[];
  quotas?: QuotaStateItem[];
  worktreeProgressByTask?: Record<string, WorktreeSetupProgressItem>;
  sessionTpsByTaskId?: Record<string, ModelTpsSnapshot>;
  pendingApprovalCount: number;
  selectedHostId: string | null;
  selection: WorkbenchSelection;
  syncing?: boolean;
  sidebarCollapsed?: boolean;
  onToggleSidebarCollapsed?: () => void;
  onSelectHost: (hostId: string) => void;
  onSelectSession: (next: WorkbenchSelection) => void;
  onFocusProject?: (projectId: string) => void;
  onTogglePin: (item: UnifiedSessionItem) => void;
  onToggleSettle: (item: UnifiedSessionItem) => void;
  onRenameSession?: (item: UnifiedSessionItem, nextTitle: string) => void;
  onSnoozeSession?: (item: UnifiedSessionItem, untilMs: number | null) => void;
  onBatchSettleCompleted?: (items: UnifiedSessionItem[]) => void;
  onDropFilesOnSession?: (item: UnifiedSessionItem, files: File[]) => void;
  onRestartThread?: (item: UnifiedSessionItem) => void | Promise<void>;
  onDiscoverProjects?: () => void;
  onProjectCreated?: (project: ProjectItem) => void;
  onOpenAddProject?: (hostId?: string | null) => void;
  onOpenNewTask: (projectId?: string | null) => void;
  onOpenSettings: (tab?: 'hosts' | 'models' | 'quotas' | 'security' | 'appearance') => void;
  onOpenJumpPalette: () => void;
  onOpenShortcutsHelp?: () => void;
  onOpenSecondaryView: (view: 'board' | 'automations' | 'workflows' | 'subscriptions' | 'usage') => void;
  onProbeWs?: () => void;
  onProbeOrReconnect: () => void;
  onJumpToPendingApproval?: () => void;
  onToggleTheme: () => void;
  onToggleThemePreset?: () => void;
  onSelectThemePreset?: (preset: ThemePreset) => void;
  onLogout: () => void;
  children: ReactNode;
}

export function AppShell({
  user,
  theme,
  themePreset = 'song_zen',
  wsSnapshot,
  hosts,
  projects,
  unifiedSessions,
  quotas = [],
  worktreeProgressByTask = {},
  sessionTpsByTaskId,
  pendingApprovalCount,
  selectedHostId,
  selection,
  syncing = false,
  sidebarCollapsed: controlledCollapsed,
  onToggleSidebarCollapsed,
  onSelectHost,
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
  onOpenSettings,
  onOpenJumpPalette,
  onOpenShortcutsHelp,
  onOpenSecondaryView,
  onProbeWs,
  onProbeOrReconnect,
  onJumpToPendingApproval,
  onToggleTheme,
  onToggleThemePreset,
  onSelectThemePreset,
  onLogout,
  children,
}: AppShellProps) {
  const checkMobileDrawerMode = () =>
    typeof window !== 'undefined' &&
    (window.innerWidth <= 860 || (window.innerHeight <= 560 && isCoarsePointerDevice()));
  const [isMobileViewport, setIsMobileViewport] = useState(checkMobileDrawerMode);
  const [internalCollapsed, setInternalCollapsed] = useState(checkMobileDrawerMode);
  const sidebarCollapsed = controlledCollapsed ?? internalCollapsed;
  const toggleSidebar = () => {
    if (onToggleSidebarCollapsed) onToggleSidebarCollapsed();
    else setInternalCollapsed((v) => !v);
  };
  const closeMobileSidebarIfOpen = () => {
    if ((isMobileViewport || checkMobileDrawerMode()) && !sidebarCollapsed) {
      toggleSidebar();
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setIsMobileViewport(checkMobileDrawerMode());
    update();
    const widthMq =
      typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 860px)') : null;
    const landscapeMq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(max-height: 560px) and (pointer: coarse)')
        : null;
    widthMq?.addEventListener?.('change', update);
    landscapeMq?.addEventListener?.('change', update);
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    return () => {
      widthMq?.removeEventListener?.('change', update);
      landscapeMq?.removeEventListener?.('change', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);

  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSavedSidebarWidth);
  const [hostFilterId, setHostFilterId] = useState<string | null>(null);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const hostMenuRef = useRef<HTMLDivElement | null>(null);
  const hostTriggerRef = useRef<HTMLButtonElement | null>(null);
  const hostPopoverRef = useRef<HTMLDivElement | null>(null);
  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const themeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const themePopoverRef = useRef<HTMLDivElement | null>(null);
  const closeDrawerBtnRef = useRef<HTMLButtonElement | null>(null);
  const mobileScrimRef = useRef<HTMLDivElement | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const railBarRef = useRef<HTMLDivElement | null>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const expandBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasMobileDrawerOpenRef = useRef(false);
  const backdropSwallowCleanupRef = useRef<(() => void) | null>(null);
  const [hostPopoverStyle, setHostPopoverStyle] = useState<CSSProperties | undefined>(undefined);
  const [themePopoverStyle, setThemePopoverStyle] = useState<CSSProperties | null>(null);

  const armBackdropClickSwallow = useCallback((armedBackdrop: Element) => {
    backdropSwallowCleanupRef.current?.();
    let timer: number | null = null;
    const cleanup = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      document.removeEventListener('click', onClickCapture, true);
      if (backdropSwallowCleanupRef.current === cleanup) {
        backdropSwallowCleanupRef.current = null;
      }
    };
    const onClickCapture = (clickEv: MouseEvent) => {
      cleanup();
      if (clickEv.target === armedBackdrop) {
        clickEv.preventDefault();
        clickEv.stopPropagation();
      }
    };
    document.addEventListener('click', onClickCapture, true);
    timer = window.setTimeout(cleanup, 400);
    backdropSwallowCleanupRef.current = cleanup;
  }, []);

  useEffect(() => {
    return () => {
      backdropSwallowCleanupRef.current?.();
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // Global Cmd/Ctrl+B toggles left thread sidebar when AppShell is topmost and focus is not inside an editable control or terminal
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        if (shellRef.current && !isTopmostModalContainer(shellRef.current)) return;
        if (document.documentElement.hasAttribute('data-overlay-open')) return;
        if (document.querySelector('.v3-terminal-shell.is-fullscreen')) return;
        const active = document.activeElement;
        if (
          active instanceof Element &&
          active.closest(
            '.xterm, input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]',
          )
        ) {
          return;
        }
        if (active instanceof HTMLElement && active.isContentEditable) return;
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [controlledCollapsed, onToggleSidebarCollapsed]);

  // Passive capture-phase scroll tracker for auto-hiding optical scrollbars (zero React re-renders)
  useEffect(() => {
    const timers = new WeakMap<HTMLElement, number>();
    const onScroll = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      target.classList.add('is-scrolling');
      const prev = timers.get(target);
      if (prev !== undefined) window.clearTimeout(prev);
      const next = window.setTimeout(() => {
        target.classList.remove('is-scrolling');
        timers.delete(target);
      }, 900);
      timers.set(target, next);
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener('scroll', onScroll, { capture: true });
    };
  }, []);

  // Close header/footer popovers on outside click (1-layer scrim swallow) / topmost Escape
  useEffect(() => {
    if (!hostMenuOpen && !themeMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      let closedAny = false;
      if (hostMenuOpen && hostMenuRef.current && target && !hostMenuRef.current.contains(target)) {
        setHostMenuOpen(false);
        closedAny = true;
      }
      if (
        themeMenuOpen &&
        target &&
        !themeMenuRef.current?.contains(target) &&
        !themePopoverRef.current?.contains(target)
      ) {
        setThemeMenuOpen(false);
        closedAny = true;
      }
      if (
        closedAny &&
        target instanceof Element &&
        target.matches('.v3-modal-backdrop, .v4-mobile-drawer-scrim')
      ) {
        armBackdropClickSwallow(target);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented || hasActiveConfirmArm()) return;
      if (e.key !== 'Escape') return;
      const anchorEl = themeMenuOpen
        ? (themePopoverRef.current ?? themeTriggerRef.current)
        : (hostPopoverRef.current ?? hostTriggerRef.current ?? hostMenuRef.current);
      if (anchorEl && !isTopmostModalContainer(anchorEl)) return;
      if (
        document.querySelector('.v3-terminal-shell.is-fullscreen') ||
        hasVisibleChildPopover({
          exclude: anchorEl,
          extraSelector: '.v3-snooze-menu, .v3-thread-ctx-menu',
        })
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const wasThemeOpen = themeMenuOpen;
      const wasHostOpen = hostMenuOpen;
      setHostMenuOpen(false);
      setThemeMenuOpen(false);
      if (wasThemeOpen) {
        themeTriggerRef.current?.focus();
      } else if (wasHostOpen) {
        hostTriggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [hostMenuOpen, themeMenuOpen, armBackdropClickSwallow]);

  // Keep hostMenu height clamped inside visualViewport across resize/keyboard/orientation/outer scroll
  useLayoutEffect(() => {
    if (!hostMenuOpen || typeof window === 'undefined') {
      setHostPopoverStyle(undefined);
      return;
    }
    const updatePos = (e?: Event) => {
      if (
        e?.type === 'scroll' &&
        hostPopoverRef.current &&
        e.target instanceof Node &&
        hostPopoverRef.current.contains(e.target)
      ) {
        return;
      }
      const vv = window.visualViewport;
      const vvTop =
        vv && typeof vv.offsetTop === 'number' && Number.isFinite(vv.offsetTop) ? vv.offsetTop : 0;
      const vvHeight =
        vv && typeof vv.height === 'number' && Number.isFinite(vv.height) && vv.height > 0
          ? vv.height
          : window.innerHeight || 800;
      const rect = hostTriggerRef.current?.getBoundingClientRect();
      const maxHeight =
        rect && rect.height > 0
          ? Math.max(120, Math.min(480, Math.floor(vvTop + vvHeight - rect.bottom - 14)))
          : Math.max(120, Math.min(480, Math.floor(vvHeight - 84)));
      setHostPopoverStyle((prev) =>
        prev && prev.maxHeight === maxHeight ? prev : { maxHeight },
      );
    };
    updatePos();
    window.addEventListener('resize', updatePos);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, updatePos);
    window.addEventListener('orientationchange', updatePos);
    window.addEventListener('scroll', updatePos, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, updatePos);
      window.removeEventListener('orientationchange', updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [hostMenuOpen]);

  useEffect(() => {
    if (!hostMenuOpen) return;
    const pop = hostPopoverRef.current;
    const detachGuard = pop
      ? attachTouchScrollGuard(pop, { allowSelfVerticalScroll: true })
      : undefined;
    const raf = window.requestAnimationFrame(() => {
      const curPop = hostPopoverRef.current;
      if (!curPop) return;
      const target =
        curPop.querySelector<HTMLButtonElement>('.v3-header-popover-row.active:not(:disabled)') ??
        curPop.querySelector<HTMLButtonElement>('.v3-header-popover-row:not(:disabled)') ??
        curPop.querySelector<HTMLButtonElement>('button:not(:disabled)') ??
        curPop;
      target.focus();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      detachGuard?.();
    };
  }, [hostMenuOpen]);

  const handleHostPopoverKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const pop = hostPopoverRef.current;
    if (!pop) return;

    if (e.key === 'Tab') {
      const focusables = Array.from(pop.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      if (focusables.length === 0) {
        e.preventDefault();
        setHostMenuOpen(false);
        hostTriggerRef.current?.focus();
        return;
      }
      const curIdx = focusables.findIndex((el) => el === document.activeElement);
      const leavingBackward = e.shiftKey && curIdx <= 0;
      const leavingForward = !e.shiftKey && curIdx === focusables.length - 1;
      if (leavingBackward || leavingForward) {
        e.preventDefault();
        setHostMenuOpen(false);
        hostTriggerRef.current?.focus();
      }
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
    const rows = Array.from(
      pop.querySelectorAll<HTMLButtonElement>('.v3-header-popover-row:not(:disabled)'),
    );
    if (rows.length === 0) return;
    e.preventDefault();
    const curIdx = rows.findIndex((el) => el === document.activeElement);
    let nextIdx = 0;
    if (e.key === 'Home') {
      nextIdx = 0;
    } else if (e.key === 'End') {
      nextIdx = rows.length - 1;
    } else if (e.key === 'ArrowDown') {
      if (curIdx >= 0) {
        nextIdx = (curIdx + 1) % rows.length;
      } else {
        const activeIdx = rows.findIndex((el) => el.classList.contains('active'));
        nextIdx = activeIdx >= 0 ? activeIdx : 0;
      }
    } else {
      nextIdx = curIdx >= 0 ? (curIdx - 1 + rows.length) % rows.length : rows.length - 1;
    }
    rows[nextIdx]?.focus();
  };

  const computeThemePopoverStyle = (): CSSProperties => {
    const margin = 8;
    const vv = typeof window !== 'undefined' ? window.visualViewport : null;
    const vw = Math.max(
      200,
      Math.round(vv?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 390) ?? 390),
    );
    const layoutH = Math.max(
      200,
      Math.round((typeof window !== 'undefined' ? window.innerHeight : 844) || vv?.height || 844),
    );
    const vh = Math.max(200, Math.round(vv?.height ?? layoutH));
    const offsetTop = Math.max(0, Math.round(vv?.offsetTop ?? 0));
    const isMiniRail = !isMobileViewport && sidebarCollapsed;
    const width = isMobileViewport
      ? Math.max(180, Math.min(268, vw - margin * 2))
      : Math.max(180, Math.min(220, vw - margin * 2));

    const triggerEl = themeTriggerRef.current;
    const rect = triggerEl?.getBoundingClientRect();
    const hasRect = Boolean(rect && (rect.width > 0 || rect.height > 0));

    let left: number;
    let bottom: number;

    if (!hasRect || !rect) {
      left = isMiniRail ? 60 : margin;
      bottom = isMobileViewport ? 68 : 56;
    } else if (isMiniRail) {
      left = Math.round(rect.right + 8);
      bottom = Math.round(layoutH - rect.bottom);
    } else if (isMobileViewport) {
      const dockEl = triggerEl?.closest('.v5-mobile-icon-dock');
      const dockRect = dockEl?.getBoundingClientRect();
      const hasDockRect = Boolean(dockRect && (dockRect.width > 0 || dockRect.height > 0));
      const anchorTop = hasDockRect && dockRect ? dockRect.top : rect.top;
      const preferredLeft =
        hasDockRect && dockRect
          ? dockRect.left + (dockRect.width - width) / 2
          : rect.left + rect.width / 2 - width / 2;
      left = Math.round(preferredLeft);
      bottom = Math.round(layoutH - anchorTop + 8);
    } else {
      left = Math.round(rect.right - width);
      bottom = Math.round(layoutH - rect.top + 8);
    }

    const maxLeft = Math.max(margin, vw - width - margin);
    left = Math.max(margin, Math.min(maxLeft, left));

    const minMaxHeight = 140;
    const minBottom = Math.max(margin, layoutH - (offsetTop + vh) + margin);
    const maxBottom = Math.max(minBottom, layoutH - (offsetTop + margin) - minMaxHeight);
    bottom = Math.max(minBottom, Math.min(maxBottom, bottom));
    const maxHeight = Math.max(minMaxHeight, Math.floor(layoutH - bottom - offsetTop - margin));

    return { left, bottom, width, maxHeight };
  };

  useLayoutEffect(() => {
    if (!themeMenuOpen || typeof window === 'undefined') {
      setThemePopoverStyle(null);
      return;
    }
    const updatePos = () => {
      const next = computeThemePopoverStyle();
      setThemePopoverStyle((prev) => {
        if (
          prev &&
          prev.left === next.left &&
          prev.bottom === next.bottom &&
          prev.width === next.width &&
          prev.maxHeight === next.maxHeight
        ) {
          return prev;
        }
        return next;
      });
    };
    updatePos();
    window.addEventListener('resize', updatePos);
    window.addEventListener(VISUAL_VIEWPORT_EVENT, updatePos);
    window.addEventListener('scroll', updatePos, true);
    return () => {
      window.removeEventListener('resize', updatePos);
      window.removeEventListener(VISUAL_VIEWPORT_EVENT, updatePos);
      window.removeEventListener('scroll', updatePos, true);
    };
  }, [themeMenuOpen, isMobileViewport, sidebarCollapsed]);

  useEffect(() => {
    if (!themeMenuOpen) return;
    const pop = themePopoverRef.current;
    const detachGuard = pop ? attachTouchScrollGuard(pop, { allowSelfVerticalScroll: true }) : undefined;
    const raf = window.requestAnimationFrame(() => {
      const curPop = themePopoverRef.current;
      if (!curPop) return;
      const target =
        curPop.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]') ??
        curPop.querySelector<HTMLButtonElement>('[role="menuitemradio"]');
      target?.focus();
    });
    return () => {
      window.cancelAnimationFrame(raf);
      detachGuard?.();
    };
  }, [themeMenuOpen]);

  const handleThemePopoverKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    const pop = themePopoverRef.current;
    if (!pop) return;

    if (e.key === 'Tab') {
      const focusables = Array.from(
        pop.querySelectorAll<HTMLButtonElement>(
          '.v4-theme-mode-btn:not(:disabled), [role="menuitemradio"]:not(:disabled)',
        ),
      );
      if (focusables.length === 0) {
        e.preventDefault();
        setThemeMenuOpen(false);
        themeTriggerRef.current?.focus();
        return;
      }
      const curIdx = focusables.findIndex((el) => el === document.activeElement);
      const leavingBackward = e.shiftKey && curIdx <= 0;
      const leavingForward = !e.shiftKey && curIdx === focusables.length - 1;
      if (leavingBackward || leavingForward) {
        e.preventDefault();
        setThemeMenuOpen(false);
        themeTriggerRef.current?.focus();
      }
      return;
    }

    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const modeBtns = Array.from(
        pop.querySelectorAll<HTMLButtonElement>('.v4-theme-mode-btn:not(:disabled)'),
      );
      const modeIdx = modeBtns.findIndex((el) => el === document.activeElement);
      if (modeIdx >= 0 && modeBtns.length > 1) {
        e.preventDefault();
        const nextModeIdx =
          e.key === 'ArrowRight'
            ? (modeIdx + 1) % modeBtns.length
            : (modeIdx - 1 + modeBtns.length) % modeBtns.length;
        modeBtns[nextModeIdx]?.focus();
      }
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
    const items = Array.from(
      pop.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]:not(:disabled)'),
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
      if (curIdx >= 0) {
        nextIdx = (curIdx + 1) % items.length;
      } else {
        const activeIdx = items.findIndex((el) => el.getAttribute('aria-checked') === 'true');
        nextIdx = activeIdx >= 0 ? activeIdx : 0;
      }
    } else {
      nextIdx = curIdx >= 0 ? (curIdx - 1 + items.length) % items.length : items.length - 1;
    }
    items[nextIdx]?.focus();
  };

  const mobileDrawerOpen = isMobileViewport && !sidebarCollapsed;

  useBackDismiss(mobileDrawerOpen, toggleSidebar, 'mobile-sidebar-drawer');
  useBackDismiss(hostMenuOpen, () => setHostMenuOpen(false), 'host-status-popover');
  useBackDismiss(themeMenuOpen, () => setThemeMenuOpen(false), 'theme-preset-popover');

  useEffect(() => {
    setHostMenuOpen(false);
    setThemeMenuOpen(false);
  }, [sidebarCollapsed, isMobileViewport]);

  // Lock background timeline touch scrolling, inert main content, & handle Escape while mobile drawer is open
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const mainEl = mainRef.current as (HTMLElement & { inert?: boolean }) | null;
    if (!mobileDrawerOpen) {
      if (mainEl && 'inert' in mainEl) mainEl.inert = false;
      if (wasMobileDrawerOpenRef.current) {
        wasMobileDrawerOpenRef.current = false;
        const restoreRaf = window.requestAnimationFrame(() => expandBtnRef.current?.focus());
        return () => window.cancelAnimationFrame(restoreRaf);
      }
      return;
    }
    const opening = !wasMobileDrawerOpenRef.current;
    wasMobileDrawerOpenRef.current = true;
    document.body.classList.add('v3-mobile-overlay-open');
    if (mainEl && 'inert' in mainEl) mainEl.inert = true;

    let openFocusRaf: number | null = null;
    if (opening) {
      openFocusRaf = window.requestAnimationFrame(() => {
        openFocusRaf = null;
        const active = document.activeElement;
        if (active instanceof Element && active.closest('aside.v3-sidebar')) return;
        closeDrawerBtnRef.current?.focus();
      });
    }

    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const drawerEl = shellRef.current?.querySelector<HTMLElement>('aside.v3-sidebar') ?? null;

      if (e.key === 'Escape') {
        if (
          hostMenuOpen ||
          themeMenuOpen ||
          hasActiveConfirmArm() ||
          document.documentElement.hasAttribute('data-overlay-open')
        ) {
          return;
        }
        if (!drawerEl || !isTopmostModalContainer(drawerEl)) return;
        if (
          hasVisibleChildPopover({
            container: drawerEl,
            extraSelector:
              '.v3-snooze-menu, .v3-thread-ctx-menu, .v4-theme-preset-popover, .v4-rail-popover, .v3-terminal-shell.is-fullscreen',
          })
        ) {
          return;
        }
        const active = document.activeElement;
        if (active instanceof Element && active.closest('[data-escape-trap="true"]')) {
          return;
        }
        e.preventDefault();
        toggleSidebar();
        return;
      }

      if (e.key === 'Tab') {
        if (
          hostMenuOpen ||
          themeMenuOpen ||
          !drawerEl ||
          !isTopmostModalContainer(drawerEl) ||
          hasVisibleChildPopover({
            container: drawerEl,
            extraSelector:
              '.v3-snooze-menu, .v3-thread-ctx-menu, .v4-theme-preset-popover, .v4-rail-popover, .v3-terminal-shell.is-fullscreen',
          })
        ) {
          return;
        }
        const focusables = Array.from(
          drawerEl.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => {
          if (!el.isConnected) return false;
          if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
          if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          let cur: HTMLElement | null = el.parentElement;
          while (cur && cur !== drawerEl) {
            if (window.getComputedStyle(cur).display === 'none') return false;
            cur = cur.parentElement;
          }
          return true;
        });
        if (focusables.length === 0) return;
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement;
        if (!active || !drawerEl.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);

    const detachScrim = mobileScrimRef.current
      ? attachBackdropTouchLock(mobileScrimRef.current)
      : undefined;
    return () => {
      if (openFocusRaf !== null) window.cancelAnimationFrame(openFocusRaf);
      document.body.classList.remove('v3-mobile-overlay-open');
      if (mainEl && 'inert' in mainEl) mainEl.inert = false;
      window.removeEventListener('keydown', onKey);
      detachScrim?.();
    };
  }, [mobileDrawerOpen, hostMenuOpen, themeMenuOpen]);

  const mobileSwipeRef = useRef<{ x: number; y: number; active: boolean } | null>(null);

  // Mobile gesture: right-swipe from main content (avoiding iOS 0–20px left back-edge) opens drawer
  useEffect(() => {
    const mainEl = mainRef.current;
    if (!mainEl || !isMobileViewport || !sidebarCollapsed) return;

    const onTouchStart = (e: TouchEvent) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t || t.clientX <= 20 || t.clientX > 140) {
        mobileSwipeRef.current = null;
        return;
      }
      const target = e.target instanceof Element ? e.target : null;
      if (
        target?.closest(
          'pre, code, table, .cc-file-code, .v3-diff-body, input, textarea, select, [contenteditable="true"], [contenteditable=""], .cc-dock, .v4-mobile-dock-scrim, .v5-mobile-control-sheet, .v3-model-popover, .v3-branch-popover, .v3-modal-backdrop, [data-no-drawer-swipe]',
        )
      ) {
        mobileSwipeRef.current = null;
        return;
      }
      mobileSwipeRef.current = { x: t.clientX, y: t.clientY, active: true };
    };

    const onTouchMove = (e: TouchEvent) => {
      const s = mobileSwipeRef.current;
      if (!s || !s.active || e.touches.length !== 1) return;
      const t = e.touches[0];
      if (!t) return;
      const dx = t.clientX - s.x;
      const dy = Math.abs(t.clientY - s.y);
      if (dy > 28 && dy > Math.abs(dx)) {
        s.active = false;
        return;
      }
      if (dx >= 56 && dy < 28) {
        s.active = false;
        toggleSidebar();
      }
    };

    const onTouchEnd = () => {
      mobileSwipeRef.current = null;
    };

    mainEl.addEventListener('touchstart', onTouchStart, { passive: true });
    mainEl.addEventListener('touchmove', onTouchMove, { passive: true });
    mainEl.addEventListener('touchend', onTouchEnd, { passive: true });
    mainEl.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      mainEl.removeEventListener('touchstart', onTouchStart);
      mainEl.removeEventListener('touchmove', onTouchMove);
      mainEl.removeEventListener('touchend', onTouchEnd);
      mainEl.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [isMobileViewport, sidebarCollapsed]);

  // Measure actual collapsed rail bar width on mobile so session header NEVER overlaps floating trigger
  useEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (!sidebarCollapsed || !isMobileViewport || !railBarRef.current) {
      shell.style.removeProperty('--rail-bar-w');
      return;
    }
    const bar = railBarRef.current;
    const sync = () => {
      const w = Math.ceil(bar.getBoundingClientRect().width);
      if (w > 0) shell.style.setProperty('--rail-bar-w', `${w}px`);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(sync);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [sidebarCollapsed, pendingApprovalCount, isMobileViewport]);

  function handleSidebarWidthChange(nextW: number) {
    setSidebarWidth(nextW);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(nextW));
    } catch {
      // ignore
    }
  }

  const activeHosts = hosts.filter((h) => !h.revokedAt);
  const currentHost =
    activeHosts.find((h) => h.id === selectedHostId) ??
    activeHosts.find((h) => h.online) ??
    activeHosts[0] ??
    null;

  const isDegraded = Boolean(wsSnapshot.degraded);

  const hostStatusLabel = isDegraded
    ? '连接中断 · 点击重连'
    : currentHost?.online
      ? wsSnapshot.rttMs !== null
        ? `在线 · ${wsSnapshot.rttMs}ms`
        : '在线'
      : currentHost?.stoppedAt
        ? '已手动停止'
        : '宿主机离线';

  const topQuotas = selectHostQuotaOverviewRows(quotas, currentHost?.id, nowMs).slice(0, 4);
  const warningQuotas = topQuotas.filter((q) => q.warning || q.exhausted);

  const shortHostName = (() => {
    if (!currentHost?.name) return '未配对';
    const raw = currentHost.name.trim();
    const cleaned = raw.replace(/^DESKTOP-/i, '').replace(/^LAPTOP-/i, '');
    return cleaned.length > 8 ? `${cleaned.slice(0, 7)}…` : cleaned || raw;
  })();

  const userInitial = (user.displayName || user.username || 'U').slice(0, 1).toUpperCase();
  const themePresetDef = getThemePresetDefinition(themePreset);

  const sidebarHeaderSlot = (
    <div className="v4-rail-header v5-rail-header-compact">
      <div className="v4-brand-row">
        <button
          type="button"
          className="v4-brand-btn"
          onClick={() => {
            onSelectSession({ kind: 'new', projectId: null });
            closeMobileSidebarIfOpen();
          }}
          data-tip="CC-AGENT 主工作台"
          aria-label="CC-AGENT 主工作台"
        >
          <span className="v4-brand-mark" data-brand-emblem="ru-kiln-lotus-seal">
            <img
              src="/icons/icon-192.v2.png"
              alt=""
              width={28}
              height={28}
              className="v4-brand-mark-img"
              draggable={false}
            />
          </span>
          <span className="v4-brand-title-wrap">
            <span className="v4-brand-title">CC-AGENT</span>
            {isDharmaLightTheme(theme, themePreset) && (
              <span className="dharma-brand-subtitle">
                {themePreset === 'song_zen' ? '宋韵禅院 · 素笺' : '敦煌金泥 · 写经'}
              </span>
            )}
          </span>
        </button>
        <div className="v4-brand-actions">
          <div ref={hostMenuRef} className="v3-header-popover-wrap v5-host-inline-wrap">
            <button
              ref={hostTriggerRef}
              type="button"
              className={`v5-host-chip ${isDegraded ? 'offline' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={hostMenuOpen}
              onClick={() => {
                if (isDegraded) {
                  onProbeOrReconnect();
                } else {
                  const next = !hostMenuOpen;
                  setHostMenuOpen(next);
                  if (next) setThemeMenuOpen(false);
                }
              }}
              data-tip={
                isDegraded
                  ? '连接中断 · 点击立即重连'
                  : `${currentHost?.name ?? '未配对主机'} · ${hostStatusLabel}`
              }
              aria-label={`宿主机状态：${currentHost?.name ?? '未配对主机'} ${hostStatusLabel}`}
            >
              <span
                className={`cc-dot ${
                  isDegraded ? 'red' : currentHost?.online ? 'online' : 'offline'
                }`}
              />
              {isMobileViewport && <ServerIcon size={11} className="v5-host-chip-ic" />}
              <span className="v5-host-chip-name">{shortHostName}</span>
              {!isMobileViewport && currentHost?.online && wsSnapshot.rttMs !== null && !isDegraded && (
                <span className="v5-host-chip-rtt mono">{wsSnapshot.rttMs}ms</span>
              )}
              <ChevronDownIcon size={10} />
            </button>

            {hostMenuOpen && (
              <div
                ref={hostPopoverRef}
                tabIndex={-1}
                style={hostPopoverStyle}
                className="v3-header-popover v4-rail-popover"
                role="dialog"
                aria-label="宿主机状态与切换"
                onKeyDown={handleHostPopoverKeyDown}
              >
                <div className="v3-header-popover-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ServerIcon size={12} /> 宿主机 ({activeHosts.filter((h) => h.online).length}/{activeHosts.length})
                  </span>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label="探活"
                      data-tip="探活重连"
                      onClick={() => {
                        if (onProbeWs) onProbeWs();
                        else onProbeOrReconnect();
                      }}
                    >
                      <RefreshIcon size={11} />
                    </button>
                    <button
                      type="button"
                      className="cc-mini-btn"
                      aria-label="管理宿主机"
                      data-tip="宿主机设置"
                      onClick={() => {
                        setHostMenuOpen(false);
                        closeMobileSidebarIfOpen();
                        onOpenSettings('hosts');
                      }}
                    >
                      <SettingsIcon size={11} />
                    </button>
                  </div>
                </div>
                <div className="v3-header-popover-list">
                  {activeHosts.length === 0 ? (
                    <div style={{ padding: 10, fontSize: 12, color: 'var(--quiet)' }}>
                      暂无已配对宿主机，点击右上角设置生成配对码。
                    </div>
                  ) : (
                    activeHosts.map((h) => {
                      const isCur = h.id === currentHost?.id;
                      const memPct =
                        h.metrics?.memTotalBytes && h.metrics?.memUsedBytes
                          ? Math.round((h.metrics.memUsedBytes / h.metrics.memTotalBytes) * 100)
                          : null;
                      const installedClis = (h.clis ?? []).filter((c) => c.installed).map((c) => c.kind);
                      return (
                        <button
                          key={h.id}
                          type="button"
                          className={`v3-header-popover-row ${isCur ? 'active' : ''}`}
                          onClick={() => {
                            onSelectHost(h.id);
                            setHostFilterId((prev) => (prev ? h.id : prev));
                            setHostMenuOpen(false);
                          }}
                        >
                          <span className={`cc-dot ${h.online ? 'online' : 'offline'}`} style={{ flexShrink: 0 }} />
                          <div className="v5-host-row-body">
                            <div className="v5-host-row-top">
                              <strong className="v5-host-row-name">{h.name}</strong>
                              <span className="mono v5-host-row-meta">
                                {h.os}/{h.arch} · v{h.version}
                              </span>
                            </div>
                            <div className="mono v5-host-row-sub">
                              {memPct !== null ? `RAM ${memPct}% · ` : ''}
                              {!h.online && h.stoppedAt
                                ? '已手动停止'
                                : installedClis.length > 0
                                  ? installedClis.join(' / ')
                                  : h.online
                                    ? '在线'
                                    : '离线'}
                            </div>
                          </div>
                          {isCur && <CheckIcon size={12} style={{ color: 'var(--ink)', flexShrink: 0 }} />}
                        </button>
                      );
                    })
                  )}
                </div>
                {topQuotas.length > 0 && (
                  <div className="v5-host-popover-quotas">
                    <div className="v5-host-popover-q-head">
                      <span>配额余量</span>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            setHostMenuOpen(false);
                            closeMobileSidebarIfOpen();
                            onOpenSecondaryView('subscriptions');
                          }}
                        >
                          额度看板
                        </button>
                        <button
                          type="button"
                          className="cc-mini-btn"
                          onClick={() => {
                            setHostMenuOpen(false);
                            closeMobileSidebarIfOpen();
                            onOpenSettings('quotas');
                          }}
                        >
                          详情
                        </button>
                      </div>
                    </div>
                    {topQuotas.map((disp) => {
                      const toneCls = disp.exhausted ? 'danger' : disp.warning ? 'warn' : '';
                      const extraHintParts: string[] = [];
                      if (disp.codexMeta?.customProvider) {
                        extraHintParts.push(
                          `自定义通道 ${disp.codexMeta.customProvider.baseUrlHost || disp.codexMeta.customProvider.id}`,
                        );
                      } else if (disp.codexMeta?.accountEmail) {
                        extraHintParts.push(disp.codexMeta.accountEmail);
                      }
                      if (disp.codexMeta?.resetCredits) {
                        extraHintParts.push(`重置卡 ${disp.codexMeta.resetCredits.availableCount} 张`);
                      }
                      const extraHint = extraHintParts.length > 0 ? ` · ${extraHintParts.join(' · ')}` : '';
                      return (
                        <div
                          key={disp.quota.id}
                          className="v4-quota-row"
                          title={
                            disp.exhausted
                              ? `${disp.displayTargetLabel} ${disp.windowLabel}：已耗尽${disp.resetText ? ` · ${disp.resetText} 后重置` : ''}${extraHint}`
                              : `${disp.displayTargetLabel} ${disp.windowLabel}：${formatQuotaRemainingWithUsed(disp)}${disp.resetText ? ` · ${disp.resetText} 后重置` : ''}${extraHint}`
                          }
                        >
                          <span className="v4-quota-name">{disp.overviewLabel}</span>
                          <span className="v4-quota-track">
                            <span
                              className={`v4-quota-fill ${toneCls}`}
                              style={{ width: `${disp.barFillPct}%` }}
                            />
                          </span>
                          <span className={`v4-quota-pct mono ${toneCls}`}>
                            {disp.shortBadgeText}
                            {disp.resetText ? ` · ${disp.resetText}` : ''}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
          <button
            ref={closeDrawerBtnRef}
            type="button"
            className="v4-rail-icon-btn"
            onClick={toggleSidebar}
            data-tip={isMobileViewport ? '关闭抽屉' : '收起左侧会话轨'}
            data-kbd={isMobileViewport ? undefined : formatShortcutForOs('⌘B')}
            aria-label="收起左侧会话轨"
          >
            {isMobileViewport ? <CloseIcon size={15} /> : <SidebarIcon size={14} />}
          </button>
        </div>
      </div>
    </div>
  );

  const renderThemePickerTrigger = (
    iconSize = 15,
    extraCls = '',
    microLabel?: string,
    activeSurface = true,
  ) =>
    (onSelectThemePreset || onToggleThemePreset) && (
      <div className="v4-rail-theme-picker" ref={activeSurface ? themeMenuRef : undefined}>
        <button
          ref={activeSurface ? themeTriggerRef : undefined}
          type="button"
          className={`v4-rail-icon-btn ${extraCls} ${activeSurface && themeMenuOpen ? 'active' : ''}`}
          onClick={() => {
            if (onSelectThemePreset) {
              const next = !themeMenuOpen;
              setThemeMenuOpen(next);
              if (next) setHostMenuOpen(false);
            } else {
              onToggleThemePreset?.();
            }
          }}
          aria-haspopup={onSelectThemePreset ? 'menu' : undefined}
          aria-expanded={onSelectThemePreset ? activeSurface && themeMenuOpen : undefined}
          data-tip={`视觉风格：${themePresetDef.name}`}
          aria-label="切换视觉主题风格"
        >
          <ContrastIcon size={iconSize} />
          {microLabel && <span className="cc-dock-micro-label">{microLabel}</span>}
        </button>
        {activeSurface &&
          themeMenuOpen &&
          onSelectThemePreset &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={themePopoverRef}
              className="v4-theme-preset-popover is-fixed-portal"
              role="menu"
              aria-label="选择视觉主题风格"
              data-testid="theme-preset-popover"
              style={themePopoverStyle ?? computeThemePopoverStyle()}
              onKeyDown={handleThemePopoverKeyDown}
            >
              <div className="v4-theme-preset-popover-head">
                <span>视觉风格</span>
                <div className="v4-theme-mode-seg" role="group" aria-label="明暗模式">
                  <button
                    type="button"
                    className={`v4-theme-mode-btn ${theme === 'light' ? 'active' : ''}`}
                    aria-pressed={theme === 'light'}
                    aria-label="切换浅色"
                    onClick={() => {
                      if (theme !== 'light') onToggleTheme();
                    }}
                  >
                    <SunIcon size={12} />
                    <span>浅色</span>
                  </button>
                  <button
                    type="button"
                    className={`v4-theme-mode-btn ${theme === 'dark' ? 'active' : ''}`}
                    aria-pressed={theme === 'dark'}
                    aria-label="切换深色"
                    onClick={() => {
                      if (theme !== 'dark') onToggleTheme();
                    }}
                  >
                    <MoonIcon size={12} />
                    <span>深色</span>
                  </button>
                </div>
              </div>
              {THEME_PRESETS.map((preset) => {
                const isActive = preset.id === themePreset;
                const swatches = theme === 'light' ? preset.swatches.light : preset.swatches.dark;
                const subLabel = theme === 'light' ? preset.lightLabel : preset.darkLabel;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isActive}
                    className={`v4-theme-preset-option ${isActive ? 'active' : ''}`}
                    onClick={() => {
                      onSelectThemePreset(preset.id);
                      setThemeMenuOpen(false);
                      themeTriggerRef.current?.focus();
                    }}
                  >
                    <span
                      className="v4-theme-preset-swatch"
                      style={{
                        background: `linear-gradient(135deg, ${swatches[0]} 0%, ${swatches[1]} 50%, ${swatches[2]} 50%, ${swatches[2]} 100%)`,
                      }}
                      aria-hidden="true"
                    />
                    <span className="v4-theme-preset-meta">
                      <span className="v4-theme-preset-name">{preset.name}</span>
                      <span className="v4-theme-preset-sub">{subLabel}</span>
                    </span>
                    {isActive && <CheckIcon size={12} className="v4-theme-preset-check" />}
                  </button>
                );
              })}
            </div>,
            document.body,
          )}
      </div>
    );

  const sidebarFooterSlot = (
    <div className="v4-rail-footer v5-icon-footer">
      {warningQuotas.length > 0 && (
        <button
          type="button"
          className={`v5-quota-warn-strip${warningQuotas.some((q) => q.exhausted) ? ' is-danger' : ''}`}
          onClick={() => {
            closeMobileSidebarIfOpen();
            onOpenSettings('quotas');
          }}
          data-tip="配额预警 · 点击查看详情"
        >
          {warningQuotas.slice(0, 2).map((disp) => (
            <span
              key={disp.quota.id}
              className={`v5-quota-warn-pill mono ${disp.exhausted ? 'danger' : 'warn'}`}
            >
              {disp.overviewLabel} {disp.shortBadgeText}
            </span>
          ))}
        </button>
      )}

      {isMobileViewport ? (
        /* Mobile 5-Item Labeled Dock: Kanban · Workflow · Automations · Theme · Settings (exact 5 children) */
        <div className="v5-mobile-icon-dock" role="toolbar" aria-label="快捷导航">
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSecondaryView('board');
            }}
            aria-label="任务看板"
          >
            <KanbanIcon size={17} />
            <span className="cc-dock-micro-label">看板</span>
          </button>
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSecondaryView('workflows');
            }}
            aria-label="多步骤工作流"
          >
            <WorkflowIcon size={17} />
            <span className="cc-dock-micro-label">工作流</span>
          </button>
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSecondaryView('automations');
            }}
            aria-label="定时自动化与用量"
          >
            <ClockIcon size={17} />
            <span className="cc-dock-micro-label">自动化</span>
          </button>
          {renderThemePickerTrigger(17, 'v5-dock-icon-btn', '风格')}
          <button
            type="button"
            className="v5-dock-icon-btn"
            onClick={() => {
              closeMobileSidebarIfOpen();
              onOpenSettings('hosts');
            }}
            aria-label="设置"
          >
            <SettingsIcon size={17} />
            <span className="cc-dock-micro-label">设置</span>
          </button>
        </div>
      ) : (
        /* Desktop 2-Tier Rail Footer: Subscription Quota Strip + Secondary Workspaces Row + System Controls Row */
        <div className="v5-desktop-rail-footer cc-layered-rail-footer" role="toolbar" aria-label="工作台工具栏">
          <button
            type="button"
            className={`cc-rail-sub-board-btn ${warningQuotas.length > 0 ? 'is-warn' : ''}`}
            onClick={() => onOpenSecondaryView('subscriptions')}
            data-tip="打开 5h / 周订阅额度与 TPS 吞吐看板"
            aria-label="订阅额度看板"
          >
            <span className="cc-rail-sub-board-left">
              <ZapIcon size={12} />
              <span>订阅额度看板</span>
            </span>
            <span className="cc-rail-sub-board-pill mono">
              {topQuotas[0] && topQuotas[0].effectiveRemainingPct !== null
                ? `${topQuotas[0].overviewLabel} 余 ${topQuotas[0].effectiveRemainingPct}%`
                : '5h · 周 · TPS'}
            </span>
          </button>
          <div className="cc-rail-views-grid">
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('board')}
              data-tip="任务看板"
              aria-label="任务看板"
            >
              <KanbanIcon size={13} />
              <span>看板</span>
            </button>
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('workflows')}
              data-tip="工作流"
              aria-label="工作流"
            >
              <WorkflowIcon size={13} />
              <span>工作流</span>
            </button>
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('automations')}
              data-tip="定时自动化"
              aria-label="自动化与用量"
            >
              <ClockIcon size={13} />
              <span>自动化</span>
            </button>
            <button
              type="button"
              className="cc-rail-view-btn"
              onClick={() => onOpenSecondaryView('usage')}
              data-tip="Token 多维用量统计"
              aria-label="Token 用量统计"
            >
              <ActivityIcon size={13} />
              <span>用量</span>
            </button>
          </div>
          <div className="cc-rail-sys-bar">
            <button
              type="button"
              className="cc-rail-settings-btn"
              onClick={() => onOpenSettings('hosts')}
              data-tip="打开设置"
              data-kbd={formatShortcutForOs('⌘,')}
              aria-label="设置"
            >
              <SettingsIcon size={13} />
              <span>设置</span>
              <span className="v3-kbd">{formatShortcutForOs('⌘,')}</span>
            </button>
            <div className="v5-rail-foot-group">
              {onOpenShortcutsHelp && (
                <button
                  type="button"
                  className="v4-rail-icon-btn"
                  onClick={onOpenShortcutsHelp}
                  data-tip="快捷键与触发器"
                  data-kbd={formatShortcutForOs('⌘/')}
                  aria-label="快捷键速查表"
                >
                  <CommandIcon size={14} />
                </button>
              )}
              {renderThemePickerTrigger(14, '', undefined, isMobileViewport || !sidebarCollapsed)}
              <button
                type="button"
                className="v4-rail-icon-btn"
                onClick={onToggleTheme}
                data-tip={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
                aria-label={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
              >
                {theme === 'dark' ? <SunIcon size={14} /> : <MoonIcon size={14} />}
              </button>
              <button
                type="button"
                className="v5-user-avatar-btn"
                onClick={() => setLogoutConfirmOpen(true)}
                data-tip={`${user.displayName || user.username} · 点击退出登录`}
                aria-label="退出登录"
              >
                {userInitial}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );

  const showMobileFloatingTrigger = sidebarCollapsed && isMobileViewport;

  return (
    <div
      ref={shellRef}
      className={`v3-shell ${sidebarCollapsed ? 'is-sidebar-collapsed' : ''} ${showMobileFloatingTrigger ? 'has-mobile-rail-trigger' : ''}`}
    >
      {/* Mobile collapsed single-icon drawer trigger with approval count & host status pip */}
      {showMobileFloatingTrigger && (
        <div
          ref={railBarRef}
          className={`v4-collapsed-rail-bar is-mobile-trigger ${pendingApprovalCount > 0 ? 'has-approval' : ''}`}
          role="toolbar"
          aria-label="展开侧栏与快捷操作"
        >
          <button
            ref={expandBtnRef}
            type="button"
            className="v4-rail-icon-btn v5-mobile-menu-btn"
            aria-label="展开左侧会话轨"
            onClick={toggleSidebar}
          >
            <MenuIcon size={19} />
            {pendingApprovalCount > 0 && (
              <span className="v5-menu-badge-num" aria-hidden="true">
                {pendingApprovalCount > 9 ? '9+' : pendingApprovalCount}
              </span>
            )}
            <span
              className={`v5-menu-host-pip ${isDegraded || !currentHost?.online ? 'offline' : 'online'}`}
              aria-hidden="true"
            />
          </button>
        </div>
      )}

      <div className="v3-body">
        {/* Desktop 52px Vertical Pure-Icon Mini Rail when sidebar is collapsed */}
        {sidebarCollapsed && !isMobileViewport && (
          <nav
            className={`v5-desktop-mini-rail ${pendingApprovalCount > 0 ? 'has-approval' : ''}`}
            aria-label="展开侧栏与快捷操作"
          >
            <div className="v5-mini-rail-stack">
              <button
                type="button"
                className="v5-mini-rail-brand"
                onClick={() => onSelectSession({ kind: 'new', projectId: null })}
                data-tip="CC-AGENT 主工作台"
                aria-label="CC-AGENT 主工作台"
              >
                <img
                  src="/icons/icon-192.v2.png"
                  alt=""
                  width={26}
                  height={26}
                  className="v4-brand-mark-img"
                  draggable={false}
                />
              </button>
              <button
                ref={expandBtnRef}
                type="button"
                className="v4-rail-icon-btn"
                data-tip="展开左侧会话轨"
                data-kbd={formatShortcutForOs('⌘B')}
                aria-label="展开左侧会话轨"
                onClick={toggleSidebar}
              >
                <SidebarIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn is-accent"
                data-tip="新建会话"
                aria-label="新建会话"
                onClick={() => onOpenNewTask()}
              >
                <NewChatIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn v4-rail-jump-quick"
                data-tip="快速跳转会话、文件或命令"
                data-kbd={formatShortcutForOs('⌘J')}
                aria-label="快速跳转"
                onClick={onOpenJumpPalette}
              >
                <SearchIcon size={15} />
              </button>
              {pendingApprovalCount > 0 && (
                <button
                  type="button"
                  className="v4-rail-icon-btn warning"
                  data-tip={`待审批 ${pendingApprovalCount} 项`}
                  aria-label={`待审批 ${pendingApprovalCount} 项`}
                  onClick={() => onJumpToPendingApproval?.()}
                >
                  <ShieldAlertIcon size={15} />
                  <span className="v5-mini-rail-badge">{pendingApprovalCount}</span>
                </button>
              )}
              <button
                type="button"
                className={`v4-rail-icon-btn v5-mini-rail-host-btn ${isDegraded || !currentHost?.online ? 'offline' : ''}`}
                data-tip={
                  warningQuotas.length > 0
                    ? `${currentHost?.name ?? '宿主机'} · ${hostStatusLabel} · 配额预警`
                    : `${currentHost?.name ?? '未配对主机'} · ${hostStatusLabel}`
                }
                aria-label={`宿主机状态：${currentHost?.name ?? '未配对主机'} ${hostStatusLabel}`}
                onClick={() => {
                  if (isDegraded) onProbeOrReconnect();
                  else onOpenSettings(warningQuotas.length > 0 ? 'quotas' : 'hosts');
                }}
              >
                <ServerIcon size={15} />
                <span
                  className={`v5-mini-host-dot ${
                    isDegraded || !currentHost?.online
                      ? 'offline'
                      : warningQuotas.length > 0
                        ? 'warn'
                        : 'online'
                  }`}
                  aria-hidden="true"
                />
              </button>
              {onOpenAddProject && (
                <button
                  type="button"
                  className="v4-rail-icon-btn"
                  data-tip="新建项目"
                  aria-label="新建项目"
                  onClick={() => onOpenAddProject(selectedHostId)}
                >
                  <FolderIcon size={15} />
                </button>
              )}
            </div>
            <div className="v5-mini-rail-stack">
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="任务看板"
                aria-label="任务看板"
                onClick={() => onOpenSecondaryView('board')}
              >
                <KanbanIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="工作流"
                aria-label="工作流"
                onClick={() => onOpenSecondaryView('workflows')}
              >
                <WorkflowIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="自动化与用量"
                aria-label="自动化与用量"
                onClick={() => onOpenSecondaryView('automations')}
              >
                <ClockIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="订阅额度与 TPS 看板"
                aria-label="订阅额度看板"
                onClick={() => onOpenSecondaryView('subscriptions')}
              >
                <ZapIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="Token 用量统计"
                aria-label="Token 用量统计"
                onClick={() => onOpenSecondaryView('usage')}
              >
                <ActivityIcon size={15} />
              </button>
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip="设置"
                data-kbd={formatShortcutForOs('⌘,')}
                aria-label="设置"
                onClick={() => onOpenSettings('hosts')}
              >
                <SettingsIcon size={15} />
              </button>
              {renderThemePickerTrigger(15, '', undefined, true)}
              <button
                type="button"
                className="v4-rail-icon-btn"
                data-tip={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
                aria-label={
                  theme === 'dark'
                    ? `切换${themePresetDef.lightLabel}`
                    : `切换${themePresetDef.darkLabel}`
                }
                onClick={onToggleTheme}
              >
                {theme === 'dark' ? <SunIcon size={15} /> : <MoonIcon size={15} />}
              </button>
              {onOpenShortcutsHelp && (
                <button
                  type="button"
                  className="v4-rail-icon-btn"
                  data-tip="快捷键与触发器"
                  data-kbd={formatShortcutForOs('⌘/')}
                  aria-label="快捷键速查表"
                  onClick={onOpenShortcutsHelp}
                >
                  <CommandIcon size={15} />
                </button>
              )}
              <button
                type="button"
                className="v5-user-avatar-btn"
                data-tip={`${user.displayName || user.username} · 退出登录`}
                aria-label="退出登录"
                onClick={() => setLogoutConfirmOpen(true)}
              >
                {userInitial}
              </button>
            </div>
          </nav>
        )}

        {isMobileViewport && !sidebarCollapsed && (
          <div
            ref={mobileScrimRef}
            className="v4-mobile-drawer-scrim"
            aria-hidden="true"
            onClick={toggleSidebar}
          />
        )}
        <ThreadSidebar
          collapsed={sidebarCollapsed}
          width={isMobileViewport ? undefined : sidebarWidth}
          onWidthChange={isMobileViewport ? undefined : handleSidebarWidthChange}
          onCollapse={() => {
            if (!sidebarCollapsed) toggleSidebar();
          }}
          headerSlot={sidebarHeaderSlot}
          footerSlot={sidebarFooterSlot}
          hosts={hosts}
          currentHost={currentHost}
          hostFilterId={hostFilterId}
          onChangeHostFilter={(nextHostId) => {
            setHostFilterId(nextHostId);
            if (nextHostId) onSelectHost(nextHostId);
          }}
          projects={projects}
          unifiedSessions={unifiedSessions}
          worktreeProgressByTask={worktreeProgressByTask}
          sessionTpsByTaskId={sessionTpsByTaskId}
          selection={selection}
          syncing={syncing}
          onSelectSession={onSelectSession}
          onFocusProject={onFocusProject}
          onTogglePin={onTogglePin}
          onToggleSettle={onToggleSettle}
          onRenameSession={onRenameSession}
          onSnoozeSession={onSnoozeSession}
          onBatchSettleCompleted={onBatchSettleCompleted}
          onDropFilesOnSession={onDropFilesOnSession}
          onRestartThread={onRestartThread}
          onDiscoverProjects={onDiscoverProjects}
          onProjectCreated={onProjectCreated}
          onOpenAddProject={
            onOpenAddProject
              ? (hid) => {
                  closeMobileSidebarIfOpen();
                  onOpenAddProject(hid);
                }
              : undefined
          }
          onOpenNewTask={(pid) => {
            closeMobileSidebarIfOpen();
            onOpenNewTask(pid);
          }}
          onOpenJumpPalette={() => {
            closeMobileSidebarIfOpen();
            onOpenJumpPalette();
          }}
          onCloseMobileDrawer={closeMobileSidebarIfOpen}
        />

        <main ref={mainRef} className="v3-workspace-card">{children}</main>
      </div>

      <DesktopTooltipLayer />

      <ConfirmModal
        open={logoutConfirmOpen}
        title="确认退出登录"
        description={`将退出当前账号（${user.displayName || user.username}），移动端下次进入需重新通过 Passkey 或 TOTP 验证码登录。`}
        confirmLabel="退出登录"
        danger
        onCancel={() => setLogoutConfirmOpen(false)}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          onLogout();
        }}
      />
    </div>
  );
}
