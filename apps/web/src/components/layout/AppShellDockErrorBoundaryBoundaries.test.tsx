// @vitest-environment jsdom
import type { GitDiffFile } from '@cc-agent/protocol';
import fs from 'node:fs';
import path from 'node:path';
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  tasksApi,
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type TaskDetailResponse,
  type TaskItem,
  type ThreadCheckpointItem,
} from '../../lib/api';
import { VISUAL_VIEWPORT_EVENT } from '../../lib/mobileTouch';
import { hasActiveConfirmArm, useConfirmArm } from '../ui/ConfirmArm';
import { ErrorBoundary } from '../ui/ErrorBoundary';
import { DesktopTooltipLayer, HarnessBadge } from '../ui/IconFirst';
import {
  RightInspectorDock,
  type InspectorTab,
  type InspectorTarget,
} from '../../features/workbench/RightInspectorDock';
import type { UnifiedSessionItem } from '../../features/workbench/sessionGrouping';
import { AppShell } from './AppShell';

const NOW_ISO = '2026-12-28T22:00:00.000Z';
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const THEME_CSS_PATH = path.resolve(__dirname, '../../styles/theme.css');

function readThemeCss(): string {
  return fs.readFileSync(THEME_CSS_PATH, 'utf8').replace(/\r\n/g, '\n');
}

function extractMediaBlocks(css: string, headerSubstring: string): string[] {
  const blocks: string[] = [];
  let idx = 0;
  while (idx < css.length) {
    const start = css.indexOf(headerSubstring, idx);
    if (start < 0) break;
    const openBrace = css.indexOf('{', start);
    if (openBrace < 0) break;
    let depth = 1;
    let pos = openBrace + 1;
    while (pos < css.length && depth > 0) {
      const ch = css[pos];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      pos += 1;
    }
    blocks.push(css.slice(start, pos));
    idx = pos;
  }
  return blocks;
}

function createDeferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface ViewportController {
  setViewport: (width: number, height: number, pointer: 'fine' | 'coarse') => void;
  triggerMediaChange: (query: string) => void;
  getListenerCount: (query: string) => number;
  restore: () => void;
}

function createViewportController(
  initWidth: number,
  initHeight: number,
  initPointer: 'fine' | 'coarse',
): ViewportController {
  const origWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const origHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const origMatchMediaDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');

  let curWidth = initWidth;
  let curHeight = initHeight;
  let curPointer: 'fine' | 'coarse' = initPointer;
  const listenersByQuery = new Map<string, Set<(ev: MediaQueryListEvent) => void>>();

  const evalQuery = (query: string): boolean => {
    const parts = query.split(',').map((p) => p.trim());
    return parts.some((part) => {
      const subParts = part.split(/\s+and\s+/i).map((s) => s.trim());
      return subParts.every((clause) => {
        const maxW = clause.match(/max-width:\s*(\d+)px/i);
        if (maxW) return curWidth <= Number(maxW[1]);
        const maxH = clause.match(/max-height:\s*(\d+)px/i);
        if (maxH) return curHeight <= Number(maxH[1]);
        if (/pointer:\s*coarse/i.test(clause) || /hover:\s*none/i.test(clause)) {
          return curPointer === 'coarse';
        }
        if (/pointer:\s*fine/i.test(clause) || /hover:\s*hover/i.test(clause)) {
          return curPointer === 'fine';
        }
        return false;
      });
    });
  };

  const syncWindowSize = () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: curWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: curHeight,
    });
  };

  syncWindowSize();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => {
      let set = listenersByQuery.get(query);
      if (!set) {
        set = new Set();
        listenersByQuery.set(query, set);
      }
      const mql = {
        get matches() {
          return evalQuery(query);
        },
        media: query,
        onchange: null,
        addEventListener: vi.fn((type: string, cb: (ev: MediaQueryListEvent) => void) => {
          if (type === 'change') set!.add(cb);
        }),
        removeEventListener: vi.fn((type: string, cb: (ev: MediaQueryListEvent) => void) => {
          if (type === 'change') set!.delete(cb);
        }),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(() => true),
      };
      return mql;
    }),
  });

  return {
    setViewport(width, height, pointer) {
      curWidth = width;
      curHeight = height;
      curPointer = pointer;
      syncWindowSize();
    },
    triggerMediaChange(query) {
      const set = listenersByQuery.get(query);
      if (!set) return;
      const ev = { matches: evalQuery(query), media: query } as MediaQueryListEvent;
      for (const cb of Array.from(set)) {
        cb(ev);
      }
    },
    getListenerCount(query) {
      return listenersByQuery.get(query)?.size ?? 0;
    },
    restore() {
      if (origWidthDesc) Object.defineProperty(window, 'innerWidth', origWidthDesc);
      if (origHeightDesc) Object.defineProperty(window, 'innerHeight', origHeightDesc);
      if (origMatchMediaDesc) Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
    },
  };
}

function makePointerEvent(type: string, pointerType: 'mouse' | 'touch' = 'mouse'): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  return ev;
}

function dispatchKey(
  target: EventTarget,
  key: string,
  opts: KeyboardEventInit & { keyCode?: number; isComposing?: boolean } = {},
): KeyboardEvent {
  const { keyCode, isComposing, ...init } = opts;
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  if (typeof keyCode === 'number') {
    Object.defineProperty(ev, 'keyCode', { value: keyCode });
  }
  if (typeof isComposing === 'boolean') {
    Object.defineProperty(ev, 'isComposing', { value: isComposing });
  }
  act(() => {
    target.dispatchEvent(ev);
  });
  return ev;
}

function setInputValue(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findBtn(root: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    b.textContent?.includes(text),
  );
}

function makeUser(): AuthUser {
  return {
    id: 'u1',
    username: 'gordon',
    displayName: 'Gordon',
    preferences: {
      theme: 'light',
      themePreset: 'song_zen',
      defaultCloneRootWindows: 'E:/githome',
      defaultCloneRootMac: '~/githome',
      dndEnabled: false,
      dndStart: '23:00',
      dndEnd: '08:00',
    },
    createdAt: NOW_ISO,
  };
}

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'h1',
    name: 'MacStudio-M4',
    os: 'darwin',
    arch: 'arm64',
    version: '0.7.0',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 1,
    metrics: { memTotalBytes: 32_000_000_000, memUsedBytes: 12_000_000_000 },
    clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeSession(overrides: Partial<UnifiedSessionItem> = {}): UnifiedSessionItem {
  return {
    key: 'task:t1',
    kind: 'task',
    id: 't1',
    hostId: 'h1',
    harness: 'codex',
    title: 'Round 19 Shell Thread',
    subtitle: 'CC-AGENT',
    projectId: 'p1',
    projectLabel: 'CC-AGENT',
    status: 'running',
    activeWriting: false,
    pinned: false,
    pinOrder: 0,
    unread: false,
    lifecycleState: 'active',
    snoozedUntil: null,
    updatedAt: NOW_ISO,
    originKind: 'managed',
    ...overrides,
  };
}

function makeShellProps(overrides: Partial<Parameters<typeof AppShell>[0]> = {}) {
  return {
    user: makeUser(),
    theme: 'light' as const,
    themePreset: 'song_zen' as const,
    wsSnapshot: {
      connected: true,
      phase: 'connected' as const,
      rttMs: 22,
      attempt: 0,
      degraded: false,
    },
    hosts: [
      makeHost({ id: 'h1', name: 'AlphaHost' }),
      makeHost({ id: 'h2', name: 'BetaHost' }),
      makeHost({ id: 'h3', name: 'GammaHost', online: false }),
    ],
    projects: [],
    unifiedSessions: [makeSession()],
    quotas: [],
    pendingApprovalCount: 1,
    selectedHostId: 'h2',
    selection: { kind: 'new' as const, projectId: null },
    onSelectHost: vi.fn(),
    onSelectSession: vi.fn(),
    onTogglePin: vi.fn(),
    onToggleSettle: vi.fn(),
    onOpenAddProject: vi.fn(),
    onOpenNewTask: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenJumpPalette: vi.fn(),
    onOpenShortcutsHelp: vi.fn(),
    onOpenSecondaryView: vi.fn(),
    onProbeOrReconnect: vi.fn(),
    onToggleTheme: vi.fn(),
    onSelectThemePreset: vi.fn(),
    onLogout: vi.fn(),
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'prj_r19',
    hostId: 'h1',
    name: 'cc-agent',
    repoPath: '/Users/dev/cc-agent',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_r19_1',
    hostId: 'h1',
    projectId: 'prj_r19',
    parentTaskId: null,
    role: 'implementer',
    title: 'Round 19 Dock Boundary Verification',
    description: 'Preserve drawer Escape isolation and empty recovery',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'worktree',
    worktreePath: '/Users/dev/wt-r19',
    branchName: 'feat/r19-shell',
    baseBranch: 'main',
    permissionLevel: 'auto_in_worktree',
    status: 'review',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeDetail(
  task: TaskItem,
  overrides: Partial<TaskDetailResponse> = {},
): TaskDetailResponse {
  return {
    task,
    sessions: [],
    events: [],
    approvals: [],
    artifacts: [],
    comments: [],
    switches: [],
    checkpoints: [],
    ...overrides,
  };
}

function makeCheckpoint(overrides: Partial<ThreadCheckpointItem> = {}): ThreadCheckpointItem {
  return {
    id: 'ck_r19_1',
    taskId: 'task_r19_1',
    sessionId: 'ses_r19_1',
    turnSeq: 1,
    refName: 'refs/cc-agent/checkpoints/task_r19_1/1',
    baseCommit: 'abc1234',
    status: 'captured',
    label: 'Round 19 Snapshot',
    authoredFiles: ['src/app.ts'],
    additions: 4,
    deletions: 1,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function ConfirmArmProbe({ testId = 'arm-btn' }: { testId?: string }) {
  const arm = useConfirmArm(10_000);
  return (
    <button
      type="button"
      data-testid={testId}
      data-armed={arm.armed ? '1' : '0'}
      onClick={() => arm.trigger(() => {})}
    >
      {arm.armed ? '确认' : '删除'}
    </button>
  );
}

describe('Round 19: AppShell, RightInspectorDock, ErrorBoundary & IconFirst Boundaries', () => {
  const mountedRoots: Root[] = [];
  let vpCtrl: ViewportController | null = null;
  let origVisualViewportDesc: PropertyDescriptor | undefined;
  let origHiddenDesc: PropertyDescriptor | undefined;
  let origIsSecureContextDesc: PropertyDescriptor | undefined;
  let origClipboardDesc: PropertyDescriptor | undefined;
  let origExecCommandDesc: PropertyDescriptor | undefined;

  function mountRoot() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    return { container, root };
  }

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    origVisualViewportDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    origHiddenDesc = Object.getOwnPropertyDescriptor(document, 'hidden');
    origIsSecureContextDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    origClipboardDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    origExecCommandDesc = Object.getOwnPropertyDescriptor(document, 'execCommand');
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    vpCtrl = createViewportController(1280, 800, 'fine');
  });

  afterEach(() => {
    while (mountedRoots.length > 0) {
      const r = mountedRoots.pop()!;
      act(() => {
        r.unmount();
      });
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    vpCtrl?.restore();
    vpCtrl = null;

    if (origVisualViewportDesc) {
      Object.defineProperty(window, 'visualViewport', origVisualViewportDesc);
    } else {
      delete (window as unknown as Record<string, unknown>).visualViewport;
    }
    if (origHiddenDesc) {
      Object.defineProperty(document, 'hidden', origHiddenDesc);
    } else {
      delete (document as unknown as Record<string, unknown>).hidden;
    }
    if (origIsSecureContextDesc) {
      Object.defineProperty(window, 'isSecureContext', origIsSecureContextDesc);
    }
    if (origClipboardDesc) {
      Object.defineProperty(navigator, 'clipboard', origClipboardDesc);
    } else {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
    if (origExecCommandDesc) {
      Object.defineProperty(document, 'execCommand', origExecCommandDesc);
    } else {
      delete (document as unknown as Record<string, unknown>).execCommand;
    }

    document.documentElement.removeAttribute('data-overlay-open');
    document.body.innerHTML = '';
    document.body.className = '';
    localStorage.clear();
  });

  /* ──────────────────────────────────────────────────────────────────────────
   * 1. AppShell.tsx Boundaries (6 tests)
   * ────────────────────────────────────────────────────────────────────────── */

  describe('AppShell.tsx boundaries', () => {
    it('reacts to coarse landscape (932×430) matchMedia change and orientationchange, keeps 5-child mobile dock, and wires collapsed mini-rail Settings with data-tip XOR title', () => {
      const onOpenSettings = vi.fn();
      const { container, root } = mountRoot();

      // Start on desktop fine pointer (1280×800), expanded
      act(() => {
        root.render(
          <AppShell {...makeShellProps({ onOpenSettings })} sidebarCollapsed={false}>
            <div>workspace</div>
          </AppShell>,
        );
      });
      expect(container.querySelector('.v5-desktop-rail-footer')).toBeTruthy();
      expect(container.querySelector('.v5-mobile-icon-dock')).toBeNull();
      expect(vpCtrl!.getListenerCount('(max-height: 560px) and (pointer: coarse)')).toBeGreaterThan(0);

      // Rotate to coarse landscape phone (932×430) and fire ONLY matchMedia change
      vpCtrl!.setViewport(932, 430, 'coarse');
      act(() => {
        vpCtrl!.triggerMediaChange('(max-height: 560px) and (pointer: coarse)');
      });
      const mobileDock = container.querySelector('.v5-mobile-icon-dock');
      expect(mobileDock).toBeTruthy();
      expect(mobileDock!.children).toHaveLength(5);
      expect(container.querySelector('.v4-mobile-drawer-scrim')).toBeTruthy();

      // Switch back to desktop via orientationchange alone
      vpCtrl!.setViewport(1280, 800, 'fine');
      act(() => {
        window.dispatchEvent(new Event('orientationchange'));
      });
      expect(container.querySelector('.v5-mobile-icon-dock')).toBeNull();
      expect(container.querySelector('.v5-desktop-rail-footer')).toBeTruthy();

      // Collapse desktop sidebar -> 52px mini-rail: Settings calls onOpenSettings('hosts') and enforces data-tip XOR title
      act(() => {
        root.render(
          <AppShell {...makeShellProps({ onOpenSettings })} sidebarCollapsed={true}>
            <div>workspace</div>
          </AppShell>,
        );
      });
      const miniRail = container.querySelector('.v5-desktop-mini-rail') as HTMLElement;
      expect(miniRail).toBeTruthy();
      const miniButtons = Array.from(miniRail.querySelectorAll<HTMLButtonElement>('button'));
      expect(miniButtons.length).toBeGreaterThanOrEqual(10);
      for (const btn of miniButtons) {
        const hasDataTip = Boolean(btn.getAttribute('data-tip'));
        const hasTitle = btn.hasAttribute('title');
        expect(hasDataTip !== hasTitle).toBe(true);
        expect(hasDataTip).toBe(true);
        expect(hasTitle).toBe(false);
      }

      const settingsBtn = miniRail.querySelector<HTMLButtonElement>('button[aria-label="设置"]');
      expect(settingsBtn).toBeTruthy();
      act(() => {
        settingsBtn!.click();
      });
      expect(onOpenSettings).toHaveBeenCalledTimes(1);
      expect(onOpenSettings).toHaveBeenCalledWith('hosts');
    });

    it('hostMenu and themeMenu capture Escape yields to higher aria-modal dialog, active ConfirmArm, fullscreen terminal, and IME 229', () => {
      const { container, root } = mountRoot();
      const armHost = mountRoot();

      act(() => {
        root.render(
          <AppShell {...makeShellProps()} sidebarCollapsed={false}>
            <div>workspace</div>
          </AppShell>,
        );
      });

      const hostTrigger = container.querySelector<HTMLButtonElement>('.v5-host-chip')!;
      const themeTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="切换视觉主题风格"]',
      )!;

      // Test both hostMenu and themeMenu under every blocking condition
      for (const mode of ['host', 'theme'] as const) {
        const openMenu = () => {
          act(() => {
            (mode === 'host' ? hostTrigger : themeTrigger).click();
          });
        };
        const getMenu = () =>
          mode === 'host'
            ? container.querySelector('.v4-rail-popover[role="dialog"]')
            : document.body.querySelector('[data-testid="theme-preset-popover"]');

        openMenu();
        expect(getMenu()).toBeTruthy();

        // 1) IME keyCode 229 and isComposing are ignored
        dispatchKey(window, 'Escape', { keyCode: 229 });
        expect(getMenu()).toBeTruthy();
        dispatchKey(window, 'Escape', { isComposing: true });
        expect(getMenu()).toBeTruthy();

        // 2) Higher [role="dialog"][aria-modal="true"] blocks Escape
        const modal = document.createElement('div');
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        document.body.appendChild(modal);
        dispatchKey(window, 'Escape');
        expect(getMenu()).toBeTruthy();
        modal.remove();

        // 3) Fullscreen terminal blocks Escape
        const fsTerm = document.createElement('div');
        fsTerm.className = 'v3-terminal-shell is-fullscreen';
        document.body.appendChild(fsTerm);
        dispatchKey(window, 'Escape');
        expect(getMenu()).toBeTruthy();
        fsTerm.remove();

        // 4) Active ConfirmArm registered AFTER menu opens gets Escape first; menu stays open
        act(() => {
          armHost.root.render(<ConfirmArmProbe testId={`arm-${mode}`} />);
        });
        const armBtn = armHost.container.querySelector<HTMLButtonElement>(
          `[data-testid="arm-${mode}"]`,
        )!;
        act(() => {
          armBtn.click();
        });
        expect(hasActiveConfirmArm()).toBe(true);
        dispatchKey(window, 'Escape');
        expect(hasActiveConfirmArm()).toBe(false);
        expect(getMenu()).toBeTruthy();

        // 5) Next unblocked Escape dismisses popover and restores trigger focus
        dispatchKey(window, 'Escape');
        expect(getMenu()).toBeNull();
        expect(document.activeElement).toBe(mode === 'host' ? hostTrigger : themeTrigger);
      }
    });

    it('outside pointerdown on .v4-mobile-drawer-scrim closes only the popover and swallows trailing scrim click (1 layer per tap), while .v3-modal-card button clicks are never swallowed', () => {
      vpCtrl!.setViewport(375, 667, 'coarse');
      const { container, root } = mountRoot();

      act(() => {
        root.render(
          <AppShell {...makeShellProps()}>
            <div>workspace</div>
          </AppShell>,
        );
      });

      const sidebar = container.querySelector<HTMLElement>('aside.v3-sidebar')!;
      expect(sidebar.className).toContain('collapsed');

      // Open mobile drawer
      const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-label="展开左侧会话轨"]')!;
      act(() => {
        expandBtn.click();
      });
      expect(sidebar.className).not.toContain('collapsed');

      const scrim = () => container.querySelector<HTMLElement>('.v4-mobile-drawer-scrim');
      expect(scrim()).toBeTruthy();

      // Open hostMenu inside mobile drawer, then tap scrim (pointerdown + click) -> ONLY hostMenu closes, drawer stays open!
      const hostTrigger = container.querySelector<HTMLButtonElement>('.v5-host-chip')!;
      act(() => {
        hostTrigger.click();
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeTruthy();

      const scrimClickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
      act(() => {
        scrim()!.dispatchEvent(makePointerEvent('pointerdown', 'touch'));
        scrim()!.dispatchEvent(scrimClickEv);
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
      expect(scrimClickEv.defaultPrevented).toBe(true);
      expect(sidebar.className).not.toContain('collapsed');
      expect(scrim()).toBeTruthy();

      // Same 1-layer scrim swallow contract for themeMenu
      const themeTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="切换视觉主题风格"]',
      )!;
      act(() => {
        themeTrigger.click();
      });
      expect(document.body.querySelector('[data-testid="theme-preset-popover"]')).toBeTruthy();

      const scrimClickEv2 = new MouseEvent('click', { bubbles: true, cancelable: true });
      act(() => {
        scrim()!.dispatchEvent(makePointerEvent('pointerdown', 'touch'));
        scrim()!.dispatchEvent(scrimClickEv2);
      });
      expect(document.body.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();
      expect(scrimClickEv2.defaultPrevented).toBe(true);
      expect(sidebar.className).not.toContain('collapsed');

      // Clicking a button inside .v3-modal-card closes popover on pointerdown and NEVER swallows the button click
      act(() => {
        hostTrigger.click();
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeTruthy();

      const modalCard = document.createElement('div');
      modalCard.className = 'v3-modal-card';
      const modalBtn = document.createElement('button');
      modalBtn.type = 'button';
      modalBtn.textContent = 'Modal Action';
      const onModalBtnClick = vi.fn();
      modalBtn.addEventListener('click', onModalBtnClick);
      modalCard.appendChild(modalBtn);
      document.body.appendChild(modalCard);

      const modalClickEv = new MouseEvent('click', { bubbles: true, cancelable: true });
      act(() => {
        modalBtn.dispatchEvent(makePointerEvent('pointerdown', 'mouse'));
        modalBtn.dispatchEvent(modalClickEv);
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
      expect(modalClickEv.defaultPrevented).toBe(false);
      expect(onModalBtnClick).toHaveBeenCalledTimes(1);
      modalCard.remove();

      // Next scrim tap (no open popover) now dismisses the mobile drawer cleanly
      act(() => {
        scrim()!.click();
      });
      expect(sidebar.className).toContain('collapsed');
    });

    it('hostMenu stays inside hostMenuRef, clamps maxHeight via visualViewport, focuses active row on rAF, supports IME-guarded roving Arrow/Home/End nav, and closes on boundary Tab/Shift+Tab restoring trigger focus', () => {
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });
      const vvState = { width: 1280, height: 420, offsetTop: 10, offsetLeft: 0 };
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        writable: true,
        value: vvState,
      });

      const { container, root } = mountRoot();
      act(() => {
        root.render(
          <AppShell {...makeShellProps()} sidebarCollapsed={false}>
            <div>workspace</div>
          </AppShell>,
        );
      });

      const hostWrap = container.querySelector<HTMLElement>('.v3-header-popover-wrap.v5-host-inline-wrap')!;
      const hostTrigger = hostWrap.querySelector<HTMLButtonElement>('.v5-host-chip')!;
      vi.spyOn(hostTrigger, 'getBoundingClientRect').mockReturnValue({
        top: 24,
        bottom: 56,
        left: 160,
        right: 250,
        width: 90,
        height: 32,
        x: 160,
        y: 24,
        toJSON: () => ({}),
      });

      act(() => {
        hostTrigger.click();
      });

      // Mounted inside hostMenuRef (NOT portaled)
      const popover = hostWrap.querySelector<HTMLElement>('.v4-rail-popover[role="dialog"]')!;
      expect(popover).toBeTruthy();
      expect(hostWrap.contains(popover)).toBe(true);

      // maxHeight = floor(vvTop(10) + vvHeight(420) - rect.bottom(56) - 14) = 360
      expect(popover.style.maxHeight).toBe('360px');

      // Re-clamps on VISUAL_VIEWPORT_EVENT
      vvState.height = 300;
      act(() => {
        window.dispatchEvent(new Event(VISUAL_VIEWPORT_EVENT));
      });
      // floor(10 + 300 - 56 - 14) = 240
      expect(popover.style.maxHeight).toBe('240px');

      // Initial rAF focuses the active host row (h2 = BetaHost)
      const rows = Array.from(
        popover.querySelectorAll<HTMLButtonElement>('.v3-header-popover-row:not(:disabled)'),
      );
      expect(rows).toHaveLength(3);
      expect(rows[1]!.classList.contains('active')).toBe(true);
      expect(document.activeElement).toBe(rows[1]);

      // IME 229 & isComposing do NOT move roving focus or close on Tab
      dispatchKey(popover, 'ArrowDown', { keyCode: 229 });
      expect(document.activeElement).toBe(rows[1]);
      dispatchKey(popover, 'Home', { isComposing: true });
      expect(document.activeElement).toBe(rows[1]);

      // ArrowDown -> rows[2] -> wraps to rows[0]; ArrowUp -> rows[2]; Home -> rows[0]; End -> rows[2]
      dispatchKey(popover, 'ArrowDown');
      expect(document.activeElement).toBe(rows[2]);
      dispatchKey(popover, 'ArrowDown');
      expect(document.activeElement).toBe(rows[0]);
      dispatchKey(popover, 'ArrowUp');
      expect(document.activeElement).toBe(rows[2]);
      dispatchKey(popover, 'Home');
      expect(document.activeElement).toBe(rows[0]);
      dispatchKey(popover, 'End');
      expect(document.activeElement).toBe(rows[2]);

      // Forward Tab on last focusable button closes popover and restores focus to hostTrigger
      const allButtons = Array.from(popover.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      expect(allButtons[allButtons.length - 1]).toBe(rows[2]);
      dispatchKey(popover, 'Tab');
      expect(hostWrap.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(hostTrigger);

      // Reopen and verify Shift+Tab on first focusable button closes popover and restores trigger focus
      act(() => {
        hostTrigger.click();
      });
      const popover2 = hostWrap.querySelector<HTMLElement>('.v4-rail-popover[role="dialog"]')!;
      const firstBtn = popover2.querySelector<HTMLButtonElement>('button:not(:disabled)')!;
      act(() => {
        firstBtn.focus();
      });
      dispatchKey(popover2, 'Tab', { shiftKey: true });
      expect(hostWrap.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(hostTrigger);
    });

    it('mobile drawer (aside.v3-sidebar) isolates Escape against higher aria-modal, ConfirmArm, focused [data-escape-trap="true"], and IME 229, and loops Tab/Shift+Tab inside visible focusables', () => {
      vpCtrl!.setViewport(375, 667, 'coarse');
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });
      const { container, root } = mountRoot();
      const armHost = mountRoot();

      act(() => {
        root.render(
          <AppShell {...makeShellProps()}>
            <div>workspace</div>
          </AppShell>,
        );
      });

      const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-label="展开左侧会话轨"]')!;
      act(() => {
        expandBtn.click();
      });
      const sidebar = container.querySelector<HTMLElement>('aside.v3-sidebar')!;
      expect(sidebar.className).not.toContain('collapsed');

      // 1) IME 229 does NOT close drawer
      dispatchKey(window, 'Escape', { keyCode: 229 });
      expect(sidebar.className).not.toContain('collapsed');

      // 2) Higher [role="dialog"][aria-modal="true"] blocks Escape
      const higherModal = document.createElement('div');
      higherModal.setAttribute('role', 'dialog');
      higherModal.setAttribute('aria-modal', 'true');
      document.body.appendChild(higherModal);
      dispatchKey(window, 'Escape');
      expect(sidebar.className).not.toContain('collapsed');
      higherModal.remove();

      // 3) Active ConfirmArm disarms first while drawer stays open
      act(() => {
        armHost.root.render(<ConfirmArmProbe testId="drawer-arm" />);
      });
      act(() => {
        armHost.container.querySelector<HTMLButtonElement>('[data-testid="drawer-arm"]')!.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      dispatchKey(window, 'Escape');
      expect(hasActiveConfirmArm()).toBe(false);
      expect(sidebar.className).not.toContain('collapsed');

      // 4) Focused [data-escape-trap="true"] blocks Escape from closing drawer
      const trapEl = document.createElement('div');
      trapEl.setAttribute('data-escape-trap', 'true');
      const trapInput = document.createElement('input');
      trapEl.appendChild(trapInput);
      sidebar.appendChild(trapEl);
      act(() => {
        trapInput.focus();
      });
      dispatchKey(window, 'Escape');
      expect(sidebar.className).not.toContain('collapsed');
      trapEl.remove();

      // 5) Tab / Shift+Tab focus loop strictly inside visible focusables of aside.v3-sidebar
      const visibleFocusables = Array.from(
        sidebar.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (el) =>
          !el.hasAttribute('hidden') &&
          el.getAttribute('aria-hidden') !== 'true' &&
          !el.closest('[hidden], [aria-hidden="true"], [inert]') &&
          window.getComputedStyle(el).display !== 'none',
      );
      expect(visibleFocusables.length).toBeGreaterThanOrEqual(3);
      const first = visibleFocusables[0]!;
      const last = visibleFocusables[visibleFocusables.length - 1]!;

      act(() => {
        last.focus();
      });
      const tabForward = dispatchKey(window, 'Tab');
      expect(tabForward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(first);

      const tabBackward = dispatchKey(window, 'Tab', { shiftKey: true });
      expect(tabBackward.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(last);

      // Focus outside sidebar gets pulled cleanly back in on Tab
      const outsideBtn = document.createElement('button');
      document.body.appendChild(outsideBtn);
      act(() => {
        outsideBtn.focus();
      });
      dispatchKey(window, 'Tab');
      expect(document.activeElement).toBe(first);
      expect(sidebar.contains(document.activeElement)).toBe(true);
      outsideBtn.remove();

      // 6) Clean Escape closes mobile drawer and restores focus to mobile expand button
      dispatchKey(window, 'Escape');
      expect(sidebar.className).toContain('collapsed');
      expect(document.activeElement).toBe(
        container.querySelector<HTMLButtonElement>('button[aria-label="展开左侧会话轨"]'),
      );
    });

    it('gates Cmd/Ctrl+B on higher modal, data-overlay-open, fullscreen terminal, input, [contenteditable="plaintext-only"], and IME 229, while allowing toggle over non-modal hostMenu and closing hostMenu on collapse', () => {
      const { container, root } = mountRoot();
      act(() => {
        root.render(
          <AppShell {...makeShellProps()}>
            <div>
              <input data-testid="ws-input" />
              <div
                data-testid="ws-plaintext"
                contentEditable="plaintext-only"
                tabIndex={0}
              />
            </div>
          </AppShell>,
        );
      });

      const sidebar = container.querySelector<HTMLElement>('aside.v3-sidebar')!;
      expect(sidebar.className).not.toContain('collapsed');

      // 1) Blocked by higher modal
      const modal = document.createElement('div');
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      document.body.appendChild(modal);
      dispatchKey(window, 'b', { ctrlKey: true });
      expect(sidebar.className).not.toContain('collapsed');
      modal.remove();

      // 2) Blocked by data-overlay-open
      document.documentElement.setAttribute('data-overlay-open', '1');
      dispatchKey(window, 'b', { metaKey: true });
      expect(sidebar.className).not.toContain('collapsed');
      document.documentElement.removeAttribute('data-overlay-open');

      // 3) Blocked by fullscreen terminal
      const fsTerm = document.createElement('div');
      fsTerm.className = 'v3-terminal-shell is-fullscreen';
      document.body.appendChild(fsTerm);
      dispatchKey(window, 'b', { ctrlKey: true });
      expect(sidebar.className).not.toContain('collapsed');
      fsTerm.remove();

      // 4) Blocked when focus is inside <input>
      const inputEl = container.querySelector<HTMLInputElement>('[data-testid="ws-input"]')!;
      act(() => {
        inputEl.focus();
      });
      dispatchKey(window, 'b', { ctrlKey: true });
      expect(sidebar.className).not.toContain('collapsed');

      // 5) Blocked when focus is inside [contenteditable="plaintext-only"]
      const plainEditable = container.querySelector<HTMLElement>('[data-testid="ws-plaintext"]')!;
      act(() => {
        plainEditable.focus();
      });
      expect(document.activeElement).toBe(plainEditable);
      dispatchKey(window, 'b', { ctrlKey: true });
      expect(sidebar.className).not.toContain('collapsed');
      act(() => {
        plainEditable.blur();
      });

      // 6) Blocked on IME 229
      dispatchKey(window, 'b', { ctrlKey: true, keyCode: 229 });
      expect(sidebar.className).not.toContain('collapsed');

      // 7) NOT blocked when non-modal hostMenu is open, AND collapsing closes hostMenu cleanly
      const hostTrigger = container.querySelector<HTMLButtonElement>('.v5-host-chip')!;
      act(() => {
        hostTrigger.click();
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeTruthy();

      const toggleEv = dispatchKey(window, 'b', { ctrlKey: true });
      expect(toggleEv.defaultPrevented).toBe(true);
      expect(sidebar.className).toContain('collapsed');
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
    });
  });

  /* ──────────────────────────────────────────────────────────────────────────
   * 2. ErrorBoundary.tsx Boundaries (4 tests)
   * ────────────────────────────────────────────────────────────────────────── */

  describe('ErrorBoundary.tsx boundaries', () => {
    function CrashableChild({ shouldThrow, message = 'Boom render fault' }: { shouldThrow: boolean; message?: string }) {
      if (shouldThrow) {
        throw new Error(message);
      }
      return <div data-testid="healthy-child">Healthy Panel</div>;
    }

    it('catches render crash inside React 19 <StrictMode> (B1), persists componentStack in collapsible details, renders Banner[role="alert"], and resets cleanly on resetKey change', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { container, root } = mountRoot();

      act(() => {
        root.render(
          <StrictMode>
            <ErrorBoundary scopeLabel="右侧检查器" resetKey="tab-a">
              <CrashableChild shouldThrow={true} message="StrictMode explosion" />
            </ErrorBoundary>
          </StrictMode>,
        );
      });

      const alertBanner = container.querySelector('.cc-banner.cc-banner-error[role="alert"]');
      expect(alertBanner).toBeTruthy();
      expect(alertBanner!.textContent).toContain('「右侧检查器」渲染时出现异常');
      expect(alertBanner!.textContent).toContain('StrictMode explosion');

      const details = container.querySelector('details.cc-error-boundary-details');
      expect(details).toBeTruthy();
      expect(details!.querySelector('summary.cc-error-boundary-summary')?.textContent).toContain(
        '查看技术堆栈详情',
      );
      const stackPre = details!.querySelector('pre.cc-error-boundary-stack');
      expect(stackPre).toBeTruthy();
      // B1: componentDidMount resets mounted=true after StrictMode double-mount so componentStack is persisted
      expect(stackPre!.textContent).toContain('Component Stack:');
      expect(stackPre!.textContent).toContain('CrashableChild');

      // Changing resetKey resets caught error state and renders healthy child
      act(() => {
        root.render(
          <StrictMode>
            <ErrorBoundary scopeLabel="右侧检查器" resetKey="tab-b">
              <CrashableChild shouldThrow={false} />
            </ErrorBoundary>
          </StrictMode>,
        );
      });
      expect(container.querySelector('.cc-error-boundary')).toBeNull();
      expect(container.querySelector('[data-testid="healthy-child"]')?.textContent).toBe(
        'Healthy Panel',
      );
    });

    it('increments retryCount and surfaces reload guidance hint on persistently throwing child, resetting retryCount to 0 on resetKey change', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { container, root } = mountRoot();

      act(() => {
        root.render(
          <ErrorBoundary fullPage scopeLabel="主工作台" resetKey="key-1">
            <CrashableChild shouldThrow={true} message="Persistent fault" />
          </ErrorBoundary>,
        );
      });

      // Before any retry, hint is hidden
      expect(container.querySelector('.cc-error-boundary-hint')).toBeNull();

      // Retry #1 -> still throws -> retryCount = 1, hint appears
      act(() => {
        findBtn(container, '尝试恢复')!.click();
      });
      expect(container.querySelector('.cc-error-boundary-hint')?.textContent).toContain(
        '已连续恢复失败 1 次',
      );

      // Retry #2 -> retryCount = 2
      act(() => {
        findBtn(container, '尝试恢复')!.click();
      });
      expect(container.querySelector('.cc-error-boundary-hint')?.textContent).toContain(
        '已连续恢复失败 2 次',
      );

      // Changing resetKey clears retryCount back to 0 even if new tree throws again
      act(() => {
        root.render(
          <ErrorBoundary fullPage scopeLabel="主工作台" resetKey="key-2">
            <CrashableChild shouldThrow={true} message="Fresh fault after tab switch" />
          </ErrorBoundary>,
        );
      });
      expect(container.querySelector('.cc-error-boundary-hint')).toBeNull();
    });

    it('copies diagnostic report with monotonic copySeq (B1), blocks synchronous double-click, surfaces is-ok/is-fail + polite sr-only status, and ignores stale copy promise after handleReset or resetKey change', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      Object.defineProperty(window, 'isSecureContext', {
        configurable: true,
        writable: true,
        value: true,
      });
      Object.defineProperty(document, 'execCommand', {
        configurable: true,
        writable: true,
        value: vi.fn(() => false),
      });

      const deferredOk = createDeferred<void>();
      const writeTextSpy = vi.fn().mockImplementationOnce(() => deferredOk.promise);
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        writable: true,
        value: { writeText: writeTextSpy },
      });

      const { container, root } = mountRoot();
      act(() => {
        root.render(
          <StrictMode>
            <ErrorBoundary fullPage scopeLabel="诊断面板" resetKey="copy-1">
              <CrashableChild shouldThrow={true} message="Clipboard trace error" />
            </ErrorBoundary>
          </StrictMode>,
        );
      });

      const copyBtn = () =>
        container.querySelector<HTMLButtonElement>('.cc-error-boundary-copy-btn')!;
      const liveStatus = () =>
        container.querySelector<HTMLElement>('.cc-sr-only[role="status"][aria-live="polite"]')!;

      // Synchronous double-click while copy is in flight calls writeText only once
      act(() => {
        copyBtn().click();
        copyBtn().click();
      });
      expect(writeTextSpy).toHaveBeenCalledTimes(1);
      const copiedText = String(writeTextSpy.mock.calls[0]![0]);
      expect(copiedText).toContain('Scope: 诊断面板');
      expect(copiedText).toContain('Error: Error: Clipboard trace error');
      expect(copiedText).toContain('Stack:');
      expect(copiedText).toContain('Component Stack:');
      expect(copyBtn().disabled).toBe(true);

      // Resolve -> is-ok + polite status announcement
      await act(async () => {
        deferredOk.resolve();
        await flushMicrotasks();
      });
      expect(copyBtn().classList.contains('is-ok')).toBe(true);
      expect(copyBtn().textContent).toBe('已复制');
      expect(liveStatus().textContent).toContain('已复制错误详情到剪贴板');

      // Failure path -> is-fail + polite failure status
      writeTextSpy.mockImplementationOnce(() => Promise.reject(new Error('denied')));
      await act(async () => {
        copyBtn().click();
        await flushMicrotasks();
      });
      expect(copyBtn().classList.contains('is-fail')).toBe(true);
      expect(copyBtn().textContent).toBe('复制失败');
      expect(liveStatus().textContent).toContain('复制错误详情失败');

      // Stale copy promise after handleReset must be ignored (B1 monotonic copySeq)
      const staleResetDeferred = createDeferred<void>();
      writeTextSpy.mockImplementationOnce(() => staleResetDeferred.promise);
      act(() => {
        copyBtn().click();
      });
      expect(copyBtn().disabled).toBe(true);
      act(() => {
        findBtn(container, '尝试恢复')!.click();
      });
      await act(async () => {
        staleResetDeferred.resolve();
        await flushMicrotasks();
      });
      expect(copyBtn().classList.contains('is-ok')).toBe(false);
      expect(copyBtn().textContent).toBe('复制错误详情');
      expect(liveStatus().textContent).toBe('');

      // Stale copy promise after resetKey change must also be ignored
      const staleKeyDeferred = createDeferred<void>();
      writeTextSpy.mockImplementationOnce(() => staleKeyDeferred.promise);
      act(() => {
        copyBtn().click();
      });
      act(() => {
        root.render(
          <StrictMode>
            <ErrorBoundary fullPage scopeLabel="诊断面板" resetKey="copy-2">
              <CrashableChild shouldThrow={true} message="New crash after resetKey" />
            </ErrorBoundary>
          </StrictMode>,
        );
      });
      await act(async () => {
        staleKeyDeferred.resolve();
        await flushMicrotasks();
      });
      expect(copyBtn().classList.contains('is-ok')).toBe(false);
      expect(copyBtn().textContent).toBe('复制错误详情');
      expect(liveStatus().textContent).toBe('');
    });

    it('renders fullPage (.is-fullpage + 刷新页面) vs inline (.is-inline + 重新渲染此面板) modes distinctly', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { container, root } = mountRoot();

      act(() => {
        root.render(
          <ErrorBoundary fullPage scopeLabel="全局壳层">
            <CrashableChild shouldThrow={true} message="Full page error" />
          </ErrorBoundary>,
        );
      });
      expect(container.querySelector('.cc-error-boundary.is-fullpage')).toBeTruthy();
      expect(container.querySelector('.cc-error-boundary.is-inline')).toBeNull();
      expect(findBtn(container, '尝试恢复')).toBeTruthy();
      expect(findBtn(container, '刷新页面')).toBeTruthy();
      expect(findBtn(container, '重新渲染此面板')).toBeUndefined();

      act(() => {
        root.render(
          <ErrorBoundary scopeLabel="设置子面板">
            <CrashableChild shouldThrow={true} message="Inline error" />
          </ErrorBoundary>,
        );
      });
      expect(container.querySelector('.cc-error-boundary.is-inline')).toBeTruthy();
      expect(container.querySelector('.cc-error-boundary.is-fullpage')).toBeNull();
      expect(findBtn(container, '重新渲染此面板')).toBeTruthy();
      expect(findBtn(container, '刷新页面')).toBeUndefined();
    });
  });

  /* ──────────────────────────────────────────────────────────────────────────
   * 3. IconFirst.tsx Boundaries (3 tests)
   * ────────────────────────────────────────────────────────────────────────── */

  describe('IconFirst.tsx boundaries', () => {
    it('HarnessBadge renders role="img", aria-label, data-tip, and zero title attributes across harnesses and sizes', () => {
      const { container, root } = mountRoot();
      const cases = [
        { harness: 'codex', expected: 'Codex', size: 'xs' as const },
        { harness: 'claude', expected: 'Claude Code', size: 'sm' as const },
        { harness: 'droid', expected: 'Droid', size: 'md' as const },
        { harness: 'antigravity', expected: 'Antigravity', size: 'sm' as const },
        { harness: 'dsh', expected: 'DSH', size: 'md' as const },
        { harness: 'pty', expected: '终端', size: 'xs' as const },
      ];

      act(() => {
        root.render(
          <div>
            {cases.map((c) => (
              <HarnessBadge key={c.harness} harness={c.harness} size={c.size} />
            ))}
          </div>,
        );
      });

      const badges = Array.from(container.querySelectorAll<HTMLElement>('.v5-harness-badge'));
      expect(badges).toHaveLength(cases.length);
      cases.forEach((c, idx) => {
        const badge = badges[idx]!;
        expect(badge.getAttribute('role')).toBe('img');
        expect(badge.getAttribute('aria-label')).toBe(c.expected);
        expect(badge.getAttribute('data-tip')).toBe(c.expected);
        expect(badge.hasAttribute('title')).toBe(false);
        expect(badge.classList.contains(`size-${c.size}`)).toBe(true);
      });
    });

    it('DesktopTooltipLayer enforces 2D visualViewport clamping, right-placement clamping, single-pass top <-> bottom auto-flip, and B5 pre-measure style reset across aligned mini-rail buttons sharing tip.left', () => {
      const origMatches = HTMLElement.prototype.matches;
      vi.spyOn(HTMLElement.prototype, 'matches').mockImplementation(function (
        this: HTMLElement,
        selector: string,
      ) {
        if (selector === ':focus-visible') return this === document.activeElement;
        return origMatches.call(this, selector);
      });

      const vvState = { width: 240, height: 100, offsetTop: 0, offsetLeft: 0 };
      Object.defineProperty(window, 'visualViewport', {
        configurable: true,
        writable: true,
        value: vvState,
      });

      // Dynamic layout geometry mock for .v5-desktop-tooltip reading its current style.left/top
      let mockTipWidth = 200;
      let mockTipHeight = 30;
      const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.classList.contains('v5-desktop-tooltip')) {
          const styleLeft = Number.parseFloat(this.style.left || '0');
          const styleTop = Number.parseFloat(this.style.top || '0');
          const isRight = this.classList.contains('is-right');
          const isTop = this.classList.contains('is-top');
          const left = isRight ? styleLeft : styleLeft - mockTipWidth / 2;
          const top = isRight
            ? styleTop - mockTipHeight / 2
            : isTop
              ? styleTop - mockTipHeight
              : styleTop;
          return {
            left,
            right: left + mockTipWidth,
            top,
            bottom: top + mockTipHeight,
            width: mockTipWidth,
            height: mockTipHeight,
            x: left,
            y: top,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return origGetBCR.call(this);
      });

      const { container, root } = mountRoot();
      act(() => {
        root.render(
          <div>
            <nav className="v5-desktop-mini-rail">
              <button type="button" data-testid="rail-a" data-tip="超长侧栏提示文本用于触发右边缘钳制">
                A
              </button>
              <button type="button" data-testid="rail-b" data-tip="短提示">
                B
              </button>
            </nav>
            <button type="button" data-testid="flip-down-to-up" data-tip="Bottom Flip">
              Flip1
            </button>
            <button type="button" data-testid="flip-up-to-down" data-tip="Top Flip">
              Flip2
            </button>
            <DesktopTooltipLayer />
          </div>,
        );
      });

      const railA = container.querySelector<HTMLButtonElement>('[data-testid="rail-a"]')!;
      const railB = container.querySelector<HTMLButtonElement>('[data-testid="rail-b"]')!;
      const flip1 = container.querySelector<HTMLButtonElement>('[data-testid="flip-down-to-up"]')!;
      const flip2 = container.querySelector<HTMLButtonElement>('[data-testid="flip-up-to-down"]')!;

      // Aligned mini-rail buttons sharing right=52 (so both compute tip.left = 60)
      vi.spyOn(railA, 'getBoundingClientRect').mockReturnValue({
        left: 12,
        right: 52,
        top: 20,
        bottom: 52,
        width: 40,
        height: 32,
        x: 12,
        y: 20,
        toJSON: () => ({}),
      });
      vi.spyOn(railB, 'getBoundingClientRect').mockReturnValue({
        left: 12,
        right: 52,
        top: 64,
        bottom: 96,
        width: 40,
        height: 32,
        x: 12,
        y: 64,
        toJSON: () => ({}),
      });

      // 1) Focus rail-a (wide 200px tooltip in 240px viewport): right placement clamps left from 60 -> 32px
      mockTipWidth = 200;
      mockTipHeight = 28;
      act(() => {
        railA.focus();
      });
      let tooltip = document.body.querySelector<HTMLElement>('.v5-desktop-tooltip')!;
      expect(tooltip).toBeTruthy();
      expect(tooltip.classList.contains('is-right')).toBe(true);
      // maxX = 240 - 8 = 232; rect.right = 60 + 200 = 260 -> nextLeft = 60 - (260 - 232) = 32
      expect(tooltip.style.left).toBe('32px');

      // 2) B5: Move focus directly to aligned rail-b (SAME tip.left = 60, narrow 60px tooltip, bottom clamped inside 100px viewport)
      // Pre-measure imperative reset MUST restore el.style.left from stale 32px back to 60px!
      mockTipWidth = 60;
      mockTipHeight = 28;
      act(() => {
        railB.focus();
      });
      tooltip = document.body.querySelector<HTMLElement>('.v5-desktop-tooltip')!;
      expect(tooltip.classList.contains('is-right')).toBe(true);
      expect(tooltip.style.left).toBe('60px');
      // railB center Y = 80, rect.bottom = 94 > maxY(92) -> clamped top = 78px
      expect(tooltip.style.top).toBe('78px');

      // 3) Single-pass bottom -> top auto-flip when preferBottom overflows maxY but fits above anchor
      vvState.width = 400;
      vvState.height = 100;
      vvState.offsetLeft = 10;
      vvState.offsetTop = 0;
      mockTipWidth = 100;
      mockTipHeight = 30;
      vi.spyOn(flip1, 'getBoundingClientRect').mockReturnValue({
        left: 160,
        right: 220,
        top: 50, // < 54 -> initial placement='bottom', top=77, rect.bottom=107 > maxY(92), flippedTop=43, 43-30=13 >= minY(8)
        bottom: 70,
        width: 60,
        height: 20,
        x: 160,
        y: 50,
        toJSON: () => ({}),
      });
      act(() => {
        flip1.focus();
      });
      tooltip = document.body.querySelector<HTMLElement>('.v5-desktop-tooltip')!;
      expect(tooltip.classList.contains('is-top')).toBe(true);
      expect(tooltip.style.top).toBe('43px');

      // 4) Single-pass top -> bottom auto-flip + 2D visualViewport offsetLeft clamping
      vvState.width = 300;
      vvState.height = 200;
      vvState.offsetLeft = 20;
      vvState.offsetTop = 10;
      mockTipWidth = 120;
      mockTipHeight = 56;
      vi.spyOn(flip2, 'getBoundingClientRect').mockReturnValue({
        left: 20, // close to minX(28) so 2D horizontal clamping shifts right
        right: 60,
        top: 66, // 66 - 10 = 56 >= 54 -> initial placement='top', top=59, rect.top=3 < minY(18), flippedTop=97, 97+56=153 <= maxY(202)
        bottom: 90,
        width: 40,
        height: 24,
        x: 20,
        y: 66,
        toJSON: () => ({}),
      });
      act(() => {
        flip2.focus();
      });
      tooltip = document.body.querySelector<HTMLElement>('.v5-desktop-tooltip')!;
      expect(tooltip.classList.contains('is-bottom')).toBe(true);
      expect(tooltip.style.top).toBe('97px');
      // minX = offsetLeft(20) + 8 = 28, halfWidth = 60 -> center left clamped >= 88
      expect(Number.parseFloat(tooltip.style.left)).toBeGreaterThanOrEqual(88);
    });

    it('DesktopTooltipLayer tears down immediately on window blur, hidden visibilitychange, touchstart, VISUAL_VIEWPORT_EVENT, and pointerType="touch"', () => {
      vi.useFakeTimers();
      const { container, root } = mountRoot();
      act(() => {
        root.render(
          <div>
            <button type="button" data-testid="tip-btn" data-tip="Hover Target">
              Btn
            </button>
            <DesktopTooltipLayer />
          </div>,
        );
      });

      const btn = container.querySelector<HTMLButtonElement>('[data-testid="tip-btn"]')!;
      vi.spyOn(btn, 'getBoundingClientRect').mockReturnValue({
        left: 200,
        right: 260,
        top: 120,
        bottom: 152,
        width: 60,
        height: 32,
        x: 200,
        y: 120,
        toJSON: () => ({}),
      });

      const showViaHover = () => {
        act(() => {
          btn.dispatchEvent(makePointerEvent('pointerover', 'mouse'));
          vi.advanceTimersByTime(240);
        });
        expect(document.body.querySelector('.v5-desktop-tooltip')).toBeTruthy();
      };

      // 1) window blur clears immediately
      showViaHover();
      act(() => {
        window.dispatchEvent(new Event('blur'));
      });
      expect(document.body.querySelector('.v5-desktop-tooltip')).toBeNull();

      // 2) document visibilitychange clears ONLY when hidden === true
      showViaHover();
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(document.body.querySelector('.v5-desktop-tooltip')).toBeTruthy();

      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(document.body.querySelector('.v5-desktop-tooltip')).toBeNull();
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });

      // 3) touchstart clears immediately
      showViaHover();
      act(() => {
        document.dispatchEvent(new Event('touchstart', { bubbles: true }));
      });
      expect(document.body.querySelector('.v5-desktop-tooltip')).toBeNull();

      // 4) VISUAL_VIEWPORT_EVENT clears immediately
      showViaHover();
      act(() => {
        window.dispatchEvent(new Event(VISUAL_VIEWPORT_EVENT));
      });
      expect(document.body.querySelector('.v5-desktop-tooltip')).toBeNull();

      // 5) pointerover with pointerType === 'touch' clears active tooltip and never schedules a new one
      showViaHover();
      act(() => {
        btn.dispatchEvent(makePointerEvent('pointerover', 'touch'));
        vi.advanceTimersByTime(300);
      });
      expect(document.body.querySelector('.v5-desktop-tooltip')).toBeNull();
    });
  });

  /* ──────────────────────────────────────────────────────────────────────────
   * 4. RightInspectorDock.tsx Boundaries (4 tests)
   * ────────────────────────────────────────────────────────────────────────── */

  describe('RightInspectorDock.tsx boundaries', () => {
    const sampleDiffFiles: GitDiffFile[] = [
      {
        path: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        lines: [
          { kind: 'context', oldLine: 1, newLine: 1, text: 'export const ok = true;' },
          { kind: 'add', oldLine: 0, newLine: 2, text: 'export const r19 = true;' },
        ],
      },
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 10,
        deletions: 2,
        lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'lockfileVersion: 9.0' }],
      },
    ];

    function renderDock(
      root: Root,
      overrides: {
        activeTab?: InspectorTab;
        dockWidth?: number;
        onChangeDockWidth?: (next: number) => void;
        onSelectTask?: (id: string) => void;
        tasks?: TaskItem[];
        task?: TaskItem;
        checkpoints?: ThreadCheckpointItem[];
      } = {},
    ) {
      const task = overrides.task ?? makeTask();
      const project = makeProject();
      const detail = makeDetail(task, {
        checkpoints: overrides.checkpoints ?? [makeCheckpoint()],
      });
      const target: InspectorTarget = { kind: 'task', task, detail, project };
      root.render(
        <RightInspectorDock
          activeTab={overrides.activeTab ?? 'diff'}
          onTabChange={vi.fn()}
          onCollapse={vi.fn()}
          dockWidth={overrides.dockWidth ?? 420}
          onChangeDockWidth={overrides.onChangeDockWidth}
          target={target}
          hosts={[]}
          selectedHostId="h1"
          tasks={overrides.tasks ?? [task]}
          ws={null}
          theme="dark"
          onSelectHost={vi.fn()}
          onRefreshDetail={vi.fn(async () => {})}
          onOpenFullDiff={vi.fn()}
          onSelectTask={overrides.onSelectTask ?? vi.fn()}
        />,
      );
    }

    it('diffFileQuery and fileFilter (N2) expose data-escape-trap="true" only when focused & non-empty and clear cleanly on IME-guarded Escape without bubbling', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: sampleDiffFiles,
        totalAdditions: 12,
        totalDeletions: 3,
      });
      vi.spyOn(tasksApi, 'files').mockResolvedValue({
        items: [{ path: 'src/app.ts', isDir: false, size: 120 }],
      });

      const { container, root } = mountRoot();
      await act(async () => {
        renderDock(root, { activeTab: 'diff' });
        await flushMicrotasks();
      });

      const windowBubbleEscSpy = vi.fn();
      window.addEventListener('keydown', windowBubbleEscSpy);

      try {
        // 1) diffFileQuery
        const diffInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
        expect(diffInput).toBeTruthy();
        expect(diffInput.getAttribute('data-escape-trap')).toBeNull();

        act(() => {
          diffInput.focus();
        });
        // Focused but empty -> no trap
        expect(diffInput.getAttribute('data-escape-trap')).toBeNull();

        act(() => {
          setInputValue(diffInput, 'app');
        });
        // Focused + non-empty -> data-escape-trap="true"
        expect(diffInput.getAttribute('data-escape-trap')).toBe('true');

        // Blurred + non-empty -> trap removed
        act(() => {
          diffInput.blur();
        });
        expect(diffInput.getAttribute('data-escape-trap')).toBeNull();

        // Re-focus + IME 229 Escape -> kept
        act(() => {
          diffInput.focus();
        });
        expect(diffInput.getAttribute('data-escape-trap')).toBe('true');
        dispatchKey(diffInput, 'Escape', { keyCode: 229 });
        expect(diffInput.value).toBe('app');
        dispatchKey(diffInput, 'Escape', { isComposing: true });
        expect(diffInput.value).toBe('app');

        // Normal Escape clears query and stops propagation before bubbling to window
        windowBubbleEscSpy.mockClear();
        const diffEsc = dispatchKey(diffInput, 'Escape');
        expect(diffEsc.defaultPrevented).toBe(true);
        expect(windowBubbleEscSpy).not.toHaveBeenCalled();
        expect(diffInput.value).toBe('');
        expect(diffInput.getAttribute('data-escape-trap')).toBeNull();

        // 2) fileFilter (N2) parity on Files tab
        await act(async () => {
          renderDock(root, { activeTab: 'files' });
          await flushMicrotasks();
        });
        const fileInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索仓库文件"]')!;
        expect(fileInput).toBeTruthy();
        expect(fileInput.getAttribute('data-escape-trap')).toBeNull();

        act(() => {
          fileInput.focus();
        });
        expect(fileInput.getAttribute('data-escape-trap')).toBeNull();
        act(() => {
          setInputValue(fileInput, 'app');
        });
        expect(fileInput.getAttribute('data-escape-trap')).toBe('true');

        act(() => {
          fileInput.blur();
        });
        expect(fileInput.getAttribute('data-escape-trap')).toBeNull();

        act(() => {
          fileInput.focus();
        });
        dispatchKey(fileInput, 'Escape', { keyCode: 229 });
        expect(fileInput.value).toBe('app');

        windowBubbleEscSpy.mockClear();
        const fileEsc = dispatchKey(fileInput, 'Escape');
        expect(fileEsc.defaultPrevented).toBe(true);
        expect(windowBubbleEscSpy).not.toHaveBeenCalled();
        expect(fileInput.value).toBe('');
        expect(fileInput.getAttribute('data-escape-trap')).toBeNull();
      } finally {
        window.removeEventListener('keydown', windowBubbleEscSpy);
      }
    });

    it('Diff inline drawers (commit/PR/rewind) and Artifacts drawers (ledgerNotes -> ledgerGoal) handle capture Escape, yield to ConfirmArm/gitMenu/confirmRewindTarget/higher aria-modal/IME 229, and consume Escape while busy', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: sampleDiffFiles,
        totalAdditions: 12,
        totalDeletions: 3,
      });
      vi.spyOn(tasksApi, 'draftPr').mockResolvedValue({
        title: 'feat: round 19',
        body: 'PR body draft',
      });
      vi.spyOn(tasksApi, 'getLedger').mockResolvedValue({
        content: '# Ledger',
        preservedNotes: 'Keep escape isolation',
      } as Awaited<ReturnType<typeof tasksApi.getLedger>>);

      const { container, root } = mountRoot();
      const armHost = mountRoot();
      const outerWindowEscSpy = vi.fn();
      window.addEventListener('keydown', outerWindowEscSpy);

      try {
        await act(async () => {
          renderDock(root, { activeTab: 'diff' });
          await flushMicrotasks();
        });

        const openGitMenu = () => {
          act(() => {
            container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
          });
        };

        // 1) Commit drawer: yields to gitMenu, ConfirmArm, higher aria-modal, IME 229; busy consumes Escape without closing; idle Escape closes + stops propagation
        openGitMenu();
        act(() => {
          findBtn(container.querySelector('.v3-diff-git-popover')!, '提交 Commit')!.click();
        });
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeTruthy();

        // Yields to gitMenuOpen
        openGitMenu();
        expect(container.querySelector('.v3-diff-git-popover')).toBeTruthy();
        dispatchKey(window, 'Escape');
        expect(container.querySelector('.v3-diff-git-popover')).toBeNull();
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeTruthy();

        // Yields to active ConfirmArm
        act(() => {
          armHost.root.render(<ConfirmArmProbe testId="dock-arm" />);
        });
        act(() => {
          armHost.container.querySelector<HTMLButtonElement>('[data-testid="dock-arm"]')!.click();
        });
        expect(hasActiveConfirmArm()).toBe(true);
        dispatchKey(window, 'Escape');
        expect(hasActiveConfirmArm()).toBe(false);
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeTruthy();

        // Yields to higher aria-modal dialog
        const higherModal = document.createElement('div');
        higherModal.setAttribute('role', 'dialog');
        higherModal.setAttribute('aria-modal', 'true');
        document.body.appendChild(higherModal);
        const modalEsc = dispatchKey(window, 'Escape');
        expect(modalEsc.defaultPrevented).toBe(false);
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeTruthy();
        higherModal.remove();

        // Ignores IME 229
        dispatchKey(window, 'Escape', { keyCode: 229 });
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeTruthy();

        // Busy diffActionBusy consumes Escape WITHOUT closing commit drawer
        const finishDeferred = createDeferred<Awaited<ReturnType<typeof tasksApi.finish>>>();
        vi.spyOn(tasksApi, 'finish').mockReturnValueOnce(finishDeferred.promise);
        act(() => {
          findBtn(container, '确认 Commit')!.click();
        });
        outerWindowEscSpy.mockClear();
        const busyCommitEsc = dispatchKey(window, 'Escape');
        expect(busyCommitEsc.defaultPrevented).toBe(true);
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeTruthy();

        await act(async () => {
          finishDeferred.resolve({} as Awaited<ReturnType<typeof tasksApi.finish>>);
          await flushMicrotasks();
        });
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeNull();

        // Idle commit drawer Escape closes cleanly and stops propagation
        openGitMenu();
        act(() => {
          findBtn(container.querySelector('.v3-diff-git-popover')!, '提交 Commit')!.click();
        });
        outerWindowEscSpy.mockClear();
        const idleCommitEsc = dispatchKey(window, 'Escape');
        expect(idleCommitEsc.defaultPrevented).toBe(true);
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('input[aria-label="Commit 提交说明"]')).toBeNull();

        // 2) PR drawer Escape dismissal
        openGitMenu();
        await act(async () => {
          findBtn(container.querySelector('.v3-diff-git-popover')!, '生成 PR')!.click();
          await flushMicrotasks();
        });
        expect(container.querySelector('textarea[aria-label="PR 描述"]')).toBeTruthy();
        outerWindowEscSpy.mockClear();
        dispatchKey(window, 'Escape');
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('textarea[aria-label="PR 描述"]')).toBeNull();

        // 3) Rewind drawer yields to confirmRewindTarget first, then closes rewindOpen on second Escape
        openGitMenu();
        act(() => {
          findBtn(container.querySelector('.v3-diff-git-popover')!, '检查点与回退')!.click();
        });
        expect(container.querySelector('.v3-rewind-panel')).toBeTruthy();
        act(() => {
          container.querySelector<HTMLButtonElement>('.v3-rewind-trigger-btn')!.click();
        });
        expect(container.querySelector('.v3-rewind-confirm')).toBeTruthy();

        // First Escape dismisses confirmRewindTarget ONLY; rewind panel stays open
        dispatchKey(window, 'Escape');
        expect(container.querySelector('.v3-rewind-confirm')).toBeNull();
        expect(container.querySelector('.v3-rewind-panel')).toBeTruthy();

        // Second Escape dismisses rewindOpen and stops propagation
        outerWindowEscSpy.mockClear();
        const rewindEsc = dispatchKey(window, 'Escape');
        expect(rewindEsc.defaultPrevented).toBe(true);
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('.v3-rewind-panel')).toBeNull();

        // 4) Artifacts tab: ledgerNotesOpen closes BEFORE ledgerGoalOpen; busy artBusy consumes Escape without closing
        await act(async () => {
          renderDock(root, { activeTab: 'artifacts' });
          await flushMicrotasks();
        });
        act(() => {
          findBtn(container, '编辑目标')!.click();
        });
        await act(async () => {
          findBtn(container, '固定决策/备忘')!.click();
          await flushMicrotasks();
        });
        expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeTruthy();
        expect(container.querySelector('textarea[aria-label="账本固定决策与备忘"]')).toBeTruthy();

        // First Escape closes ledgerNotesOpen ONLY
        outerWindowEscSpy.mockClear();
        dispatchKey(window, 'Escape');
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('textarea[aria-label="账本固定决策与备忘"]')).toBeNull();
        expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeTruthy();

        // Busy artBusy consumes Escape without closing ledgerGoalOpen
        const saveGoalDeferred = createDeferred<Awaited<ReturnType<typeof tasksApi.updateSettings>>>();
        vi.spyOn(tasksApi, 'updateSettings').mockReturnValueOnce(saveGoalDeferred.promise);
        act(() => {
          findBtn(container, '保存目标')!.click();
        });
        outerWindowEscSpy.mockClear();
        const busyArtEsc = dispatchKey(window, 'Escape');
        expect(busyArtEsc.defaultPrevented).toBe(true);
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeTruthy();

        await act(async () => {
          saveGoalDeferred.resolve({} as Awaited<ReturnType<typeof tasksApi.updateSettings>>);
          await flushMicrotasks();
        });
        expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeNull();

        // Reopen ledgerGoalOpen and verify clean idle Escape closes it
        act(() => {
          findBtn(container, '编辑目标')!.click();
        });
        expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeTruthy();
        outerWindowEscSpy.mockClear();
        dispatchKey(window, 'Escape');
        expect(outerWindowEscSpy).not.toHaveBeenCalled();
        expect(container.querySelector('textarea[aria-label="任务目标与验收标准"]')).toBeNull();
      } finally {
        window.removeEventListener('keydown', outerWindowEscSpy);
      }
    });

    it('.v3-dock-resizer ignores IME 229 and jumps to 300/780 on Home/End; PR/goal/notes textareas use semantic .v3-dock-textarea without inline fontSize; subtask button includes .v3-subtask-card-btn', async () => {
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: sampleDiffFiles,
        totalAdditions: 12,
        totalDeletions: 3,
      });
      vi.spyOn(tasksApi, 'draftPr').mockResolvedValue({
        title: 'feat: semantic textarea',
        body: 'Body text',
      });
      vi.spyOn(tasksApi, 'getLedger').mockResolvedValue({
        content: '# Ledger',
        preservedNotes: 'Pinned note',
      } as Awaited<ReturnType<typeof tasksApi.getLedger>>);

      const onChangeDockWidth = vi.fn();
      const onSelectTask = vi.fn();
      const parentTask = makeTask({ id: 'task_parent' });
      const childTask = makeTask({
        id: 'task_child_1',
        parentTaskId: 'task_parent',
        role: 'reviewer',
        title: 'Run boundary regressions',
      });

      const { container, root } = mountRoot();
      await act(async () => {
        renderDock(root, {
          activeTab: 'diff',
          dockWidth: 420,
          onChangeDockWidth,
          onSelectTask,
          task: parentTask,
          tasks: [parentTask, childTask],
        });
        await flushMicrotasks();
      });

      // 1) .v3-dock-resizer keyboard & IME 229 guards
      const resizer = container.querySelector<HTMLElement>('.v3-dock-resizer')!;
      expect(resizer).toBeTruthy();
      expect(resizer.getAttribute('role')).toBe('separator');
      expect(resizer.getAttribute('aria-valuemin')).toBe('300');
      expect(resizer.getAttribute('aria-valuemax')).toBe('780');

      dispatchKey(resizer, 'Home', { keyCode: 229 });
      dispatchKey(resizer, 'End', { isComposing: true });
      dispatchKey(resizer, 'ArrowLeft', { keyCode: 229 });
      expect(onChangeDockWidth).not.toHaveBeenCalled();

      dispatchKey(resizer, 'Home');
      expect(onChangeDockWidth).toHaveBeenLastCalledWith(300);
      dispatchKey(resizer, 'End');
      expect(onChangeDockWidth).toHaveBeenLastCalledWith(780);
      dispatchKey(resizer, 'ArrowLeft');
      expect(onChangeDockWidth).toHaveBeenLastCalledWith(444);
      dispatchKey(resizer, 'ArrowRight');
      expect(onChangeDockWidth).toHaveBeenLastCalledWith(396);

      // 2) PR textarea uses semantic .v3-dock-textarea without inline fontSize
      act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!.click();
      });
      await act(async () => {
        findBtn(container.querySelector('.v3-diff-git-popover')!, '生成 PR')!.click();
        await flushMicrotasks();
      });
      const prTa = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="PR 描述"]')!;
      expect(prTa).toBeTruthy();
      expect(prTa.classList.contains('v3-dock-textarea')).toBe(true);
      expect(prTa.style.fontSize).toBe('');

      // 3) Artifacts goal & notes textareas use semantic .v3-dock-textarea without inline fontSize
      await act(async () => {
        renderDock(root, {
          activeTab: 'artifacts',
          dockWidth: 420,
          onChangeDockWidth,
          onSelectTask,
          task: parentTask,
          tasks: [parentTask, childTask],
        });
        await flushMicrotasks();
      });
      act(() => {
        findBtn(container, '编辑目标')!.click();
      });
      await act(async () => {
        findBtn(container, '固定决策/备忘')!.click();
        await flushMicrotasks();
      });
      const goalTa = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="任务目标与验收标准"]',
      )!;
      const notesTa = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="账本固定决策与备忘"]',
      )!;
      expect(goalTa.classList.contains('v3-dock-textarea')).toBe(true);
      expect(goalTa.style.fontSize).toBe('');
      expect(notesTa.classList.contains('v3-dock-textarea')).toBe(true);
      expect(notesTa.classList.contains('is-tall')).toBe(true);
      expect(notesTa.style.fontSize).toBe('');

      // 4) Subtasks tab renders .v3-subtask-card-btn
      await act(async () => {
        renderDock(root, {
          activeTab: 'subtasks',
          dockWidth: 420,
          onChangeDockWidth,
          onSelectTask,
          task: parentTask,
          tasks: [parentTask, childTask],
        });
        await flushMicrotasks();
      });
      const subtaskBtn = container.querySelector<HTMLButtonElement>('button.v3-subtask-card-btn')!;
      expect(subtaskBtn).toBeTruthy();
      expect(subtaskBtn.classList.contains('cc-card')).toBe(true);
      act(() => {
        subtaskBtn.click();
      });
      expect(onSelectTask).toHaveBeenCalledWith('task_child_1');
    });

    it('filtered-empty Diff renders .v3-diff-empty-state with one-click 清除筛选 and 显示全部文件 actions restoring visible diff files cleanly', async () => {
      const noiseOnlyFiles: GitDiffFile[] = [
        {
          path: 'pnpm-lock.yaml',
          status: 'modified',
          additions: 12,
          deletions: 4,
          lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'lockfileVersion: 9.0' }],
        },
        {
          path: 'src/app.test.ts',
          status: 'modified',
          additions: 3,
          deletions: 1,
          lines: [{ kind: 'add', oldLine: 0, newLine: 1, text: 'expect(true).toBe(true);' }],
        },
      ];
      vi.spyOn(tasksApi, 'diff').mockResolvedValue({
        files: noiseOnlyFiles,
        totalAdditions: 15,
        totalDeletions: 5,
      });

      const { container, root } = mountRoot();
      await act(async () => {
        renderDock(root, { activeTab: 'diff' });
        await flushMicrotasks();
      });
      expect(container.querySelectorAll('.v3-diff-file-card')).toHaveLength(2);

      // 1) Query filter produces filtered-empty state -> clicking 清除筛选 restores all diff cards
      const queryInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选变更文件"]')!;
      act(() => {
        setInputValue(queryInput, 'no-such-file-xyz');
      });
      expect(container.querySelectorAll('.v3-diff-file-card')).toHaveLength(0);
      let emptyState = container.querySelector<HTMLElement>('.v3-diff-empty-state')!;
      expect(emptyState).toBeTruthy();
      expect(emptyState.textContent).toContain('未找到匹配「no-such-file-xyz」的变更文件');
      const clearFilterBtn = findBtn(emptyState, '清除筛选')!;
      expect(clearFilterBtn).toBeTruthy();

      act(() => {
        clearFilterBtn.click();
      });
      expect(container.querySelector('.v3-diff-empty-state')).toBeNull();
      expect(container.querySelectorAll('.v3-diff-file-card')).toHaveLength(2);

      // 2) Noise filter hides all noise-only files -> clicking 显示全部文件 restores all diff cards
      const noiseToggle = findBtn(container, '滤噪 (2)')!;
      expect(noiseToggle).toBeTruthy();
      act(() => {
        noiseToggle.click();
      });
      expect(container.querySelectorAll('.v3-diff-file-card')).toHaveLength(0);
      emptyState = container.querySelector<HTMLElement>('.v3-diff-empty-state')!;
      expect(emptyState).toBeTruthy();
      expect(emptyState.textContent).toContain('当前 2 个改动均为测试/锁文件');
      const showAllBtn = findBtn(emptyState, '显示全部文件')!;
      expect(showAllBtn).toBeTruthy();

      act(() => {
        showAllBtn.click();
      });
      expect(container.querySelector('.v3-diff-empty-state')).toBeNull();
      expect(container.querySelectorAll('.v3-diff-file-card')).toHaveLength(2);
    });
  });

  /* ──────────────────────────────────────────────────────────────────────────
   * 5. Static CSS & 6-Theme WCAG AA Hygiene (theme.css, 2 tests)
   * ────────────────────────────────────────────────────────────────────────── */

  describe('Static CSS & 6-Theme WCAG AA hygiene (theme.css)', () => {
    it('wraps legacy .cc-dock-tab:hover and .cc-dock-close:hover in @media (hover: hover), preserves Dark Song Zen #a5b4fc !important, and keeps Round 19 between Round 18 and final prefers-reduced-motion free of forbidden tokens/queries', () => {
      const css = readThemeCss();

      // Every .cc-dock-tab:hover and .cc-dock-close:hover occurrence must sit inside @media (hover: hover)
      const hoverBlocks = extractMediaBlocks(css, '@media (hover: hover)');
      const tabHoverMatches = [...css.matchAll(/\.cc-dock-tab:hover\b/g)];
      const closeHoverMatches = [...css.matchAll(/\.cc-dock-close:hover\b/g)];
      expect(tabHoverMatches.length).toBeGreaterThanOrEqual(2);
      expect(closeHoverMatches.length).toBeGreaterThanOrEqual(1);
      for (const m of [...tabHoverMatches, ...closeHoverMatches]) {
        const idx = m.index!;
        const insideHover = hoverBlocks.some((blk) => {
          const start = css.indexOf(blk);
          return idx >= start && idx < start + blk.length;
        });
        expect(insideHover).toBe(true);
      }

      // Dark Song Zen #a5b4fc !important preserved
      expect(css).toMatch(
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='classic'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.v5-dock-icon-tab\.active,\s*:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='classic'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.cc-dock\s+\.v5-dock-icon-tab\s+\.v5-dock-tab-badge\s*\{\s*color:\s*#a5b4fc !important;\s*\}/,
      );

      // Round 19 tail sits strictly between Round 18 and final @media (prefers-reduced-motion: reduce)
      const round18Idx = css.indexOf('/* ─── Round 18:');
      const round19Idx = css.indexOf('/* ─── Round 19:');
      const reducedMotionIdx = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
      expect(round18Idx).toBeGreaterThan(0);
      expect(round19Idx).toBeGreaterThan(round18Idx);
      expect(reducedMotionIdx).toBeGreaterThan(round19Idx);

      const r19Block = css.slice(round19Idx, reducedMotionIdx);
      // Zero raw #hex colors in Round 19 block
      expect(r19Block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      // Zero forbidden legacy media queries or non-existent tokens
      expect(r19Block).not.toContain('@media (hover: none), (pointer: coarse)');
      expect(r19Block).not.toContain(
        '@media (max-width: 860px), (max-height: 560px) and (pointer: coarse)',
      );
      expect(r19Block).not.toContain('@media (max-width: 640px) {');
      expect(r19Block).not.toContain('--surface-hover');
    });

    it('enforces B2 dark avatar hover, B3 !important active dock & Light error banner contrast, B4 coarse landscape drawer parity, N1 rail wrap, Monochrome 4-8px radii + achromatic harness badge, and coarse 40px/44px !important floors', () => {
      const css = readThemeCss();
      const round19Idx = css.indexOf('/* ─── Round 19:');
      const reducedMotionIdx = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
      const r19Block = css.slice(round19Idx, reducedMotionIdx);

      // B2: Dark non-mono .v5-user-avatar-btn:hover flips to var(--ink) / var(--bg) inside @media (hover: hover)
      const r19HoverBlocks = extractMediaBlocks(r19Block, '@media (hover: hover)');
      const hoverBlock = r19HoverBlocks.find((b) => b.includes('.v5-user-avatar-btn:hover'));
      expect(hoverBlock).toBeTruthy();
      expect(hoverBlock!).toMatch(
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.v5-user-avatar-btn:hover\s*\{[^}]*background:\s*var\(--ink\);[^}]*color:\s*var\(--bg\);/s,
      );

      // B3: !important .v5-dock-icon-btn.active across Light/Dark/Monochrome & Light .cc-error-boundary .cc-banner-error
      expect(r19Block).toMatch(
        /:root\[data-theme='light'\]\s+\.v5-dock-icon-btn\.active\s*\{[^}]*!important;/s,
      );
      expect(r19Block).toMatch(
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.v5-dock-icon-btn\.active\s*\{[^}]*!important;/s,
      );
      expect(r19Block).toMatch(
        /:root:not\(\[data-theme='light'\]\)\[data-theme-preset='monochrome'\]\s+\.v5-dock-icon-btn\.active\s*\{[^}]*!important;/s,
      );
      expect(r19Block).toContain(":root[data-theme='light'] .cc-error-boundary .cc-banner-error");

      // B4: Coarse landscape @media (max-height: 560px) and (pointer: coarse) drawer parity
      const landscapeBlocks = extractMediaBlocks(
        r19Block,
        '@media (max-height: 560px) and (pointer: coarse)',
      );
      expect(landscapeBlocks).toHaveLength(1);
      const landscapeBlock = landscapeBlocks[0]!;
      expect(landscapeBlock).toMatch(
        /\.v3-body,\s*\.v3-shell\.is-sidebar-collapsed\s+\.v3-body\s*\{\s*padding:\s*0;\s*\}/,
      );
      expect(landscapeBlock).toMatch(
        /\.v3-sidebar\s*\{[^}]*padding:\s*calc\([^;]+!important;/s,
      );
      expect(landscapeBlock).toContain('.v3-sidebar-scroll');

      // N1 + Coarse 40px/44px !important floors inside @media (pointer: coarse), (hover: none)
      const coarseBlocks = extractMediaBlocks(r19Block, '@media (pointer: coarse), (hover: none)');
      expect(coarseBlocks).toHaveLength(1);
      const coarseBlock = coarseBlocks[0]!;
      expect(coarseBlock).toMatch(/\.cc-rail-sys-bar\s*\{\s*flex-wrap:\s*wrap;\s*\}/);
      expect(coarseBlock).toContain('min-height: 44px;');
      expect(coarseBlock).toContain('min-height: 44px !important;');
      expect(coarseBlock).toContain('width: 40px !important;');
      expect(coarseBlock).toContain('min-width: 40px !important;');
      expect(coarseBlock).toContain('height: 40px !important;');
      expect(coarseBlock).toContain('min-height: 40px !important;');

      // Monochrome 4-8px radii + achromatic .v5-harness-badge
      expect(r19Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v5-harness-badge[\s\S]*?border-radius:\s*4px;[\s\S]*?background:\s*var\(--well\);[\s\S]*?border-color:\s*var\(--line\);[\s\S]*?color:\s*var\(--ink\);/,
      );
      const monoRadiusMatches = [
        ...r19Block.matchAll(/\[data-theme-preset='monochrome'\][^{]*\{[^}]*border-radius:\s*(\d+)px/g),
      ];
      expect(monoRadiusMatches.length).toBeGreaterThanOrEqual(5);
      for (const m of monoRadiusMatches) {
        const px = Number(m[1]);
        expect(px).toBeGreaterThanOrEqual(4);
        expect(px).toBeLessThanOrEqual(8);
      }
    });
  });
});
