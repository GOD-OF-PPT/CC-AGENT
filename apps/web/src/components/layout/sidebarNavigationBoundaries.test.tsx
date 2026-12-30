// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser, HostItem, QuotaStateItem } from '../../lib/api';
import type { UnifiedSessionItem } from '../../features/workbench/sessionGrouping';
import { ThreadSidebar } from '../../features/workbench/ThreadSidebar';
import { AppShell } from './AppShell';

const NOW_ISO = '2026-12-28T05:00:00.000Z';

function mockViewport(width: number, height: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: height,
  });
  window.matchMedia = vi.fn((q: string) => {
    const matchesMaxW = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesMaxH = (() => {
      const m = q.match(/max-height:\s*(\d+)px/);
      return m ? height <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMaxW || matchesMaxH || matchesPointer,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function mockNavigatorPlatform(platform: string, userAgentDataPlatform?: string) {
  Object.defineProperty(navigator, 'platform', {
    configurable: true,
    value: platform,
  });
  Object.defineProperty(navigator, 'userAgentData', {
    configurable: true,
    value: userAgentDataPlatform ? { platform: userAgentDataPlatform } : undefined,
  });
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
    name: 'DESKTOP-Q6CO5U9',
    os: 'win32',
    arch: 'x64',
    version: '0.7.0',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 1,
    metrics: {},
    clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
    cloneRoot: 'E:/githome',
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
    title: 'Fix sidebar keyboard navigation',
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

function makeQuota(overrides: Partial<QuotaStateItem> = {}): QuotaStateItem {
  return {
    id: 'q1',
    hostId: 'h1',
    harness: 'codex',
    modelKey: 'codex-account',
    usedPercent: 88,
    status: 'warning',
    resetAt: new Date(Date.now() + 90 * 60_000).toISOString(),
    source: 'active_rpc',
    detail: {
      primaryUsedPercent: 88,
      windowDurationMins: 300,
    },
    updatedAt: NOW_ISO,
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
      rttMs: 24,
      attempt: 0,
      degraded: false,
    },
    hosts: [makeHost()],
    projects: [],
    unifiedSessions: [makeSession()],
    quotas: [] as QuotaStateItem[],
    pendingApprovalCount: 0,
    selectedHostId: 'h1',
    selection: { kind: 'new' as const, projectId: null },
    onSelectHost: vi.fn(),
    onSelectSession: vi.fn(),
    onTogglePin: vi.fn(),
    onToggleSettle: vi.fn(),
    onRenameSession: vi.fn(),
    onSnoozeSession: vi.fn(),
    onDiscoverProjects: vi.fn(),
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

function makeTouchEvent(type: string, x: number, y: number): TouchEvent {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  const point = { clientX: x, clientY: y };
  Object.defineProperty(ev, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : [point] });
  Object.defineProperty(ev, 'changedTouches', { value: [point] });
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

describe('Round 1 Sidebar & Navigation Boundaries', () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'platform');
  const origPlatformOwn = Object.getOwnPropertyDescriptor(navigator, 'platform');
  const origUaDataOwn = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');
  const mountedRoots: Array<ReturnType<typeof createRoot>> = [];

  function mountRoot() {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    return { container, root };
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    mockViewport(1440, 900, false);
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
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: origInnerHeight,
    });
    window.matchMedia = origMatchMedia;
    if (origPlatformOwn) {
      Object.defineProperty(navigator, 'platform', origPlatformOwn);
    } else {
      delete (navigator as unknown as Record<string, unknown>).platform;
      if (origPlatformDesc) Object.defineProperty(Navigator.prototype, 'platform', origPlatformDesc);
    }
    if (origUaDataOwn) {
      Object.defineProperty(navigator, 'userAgentData', origUaDataOwn);
    } else {
      delete (navigator as unknown as Record<string, unknown>).userAgentData;
    }
    document.body.innerHTML = '';
    document.body.className = '';
    localStorage.clear();
  });

  describe('AppShell Portaled Theme Popover, Host Menu, Status Indicators & OS Shortcuts', () => {
    it('portals .v4-theme-preset-popover.is-fixed-portal to document.body from collapsed 52px desktop mini-rail, expanded footer, and mobile 5-slot dock (clamped on 320px/375px)', () => {
      const { container, root } = mountRoot();

      // 1) Collapsed 52px desktop mini-rail
      mockViewport(1440, 900, false);
      act(() => {
        root.render(
          <AppShell {...makeShellProps()} sidebarCollapsed={true}>
            <div>workspace</div>
          </AppShell>,
        );
      });

      const miniRail = container.querySelector('.v5-desktop-mini-rail') as HTMLElement;
      expect(miniRail).toBeTruthy();
      const miniTrigger = miniRail.querySelector<HTMLButtonElement>(
        'button[aria-label="切换视觉主题风格"]',
      );
      expect(miniTrigger).toBeTruthy();
      expect(miniTrigger!.getAttribute('aria-haspopup')).toBe('menu');
      expect(miniTrigger!.getAttribute('aria-expanded')).toBe('false');

      act(() => {
        miniTrigger!.click();
      });
      // Must be portaled directly into document.body, never clipped inside the 52px rail
      expect(miniRail.querySelector('.v4-theme-preset-popover')).toBeNull();
      expect(container.querySelector('.v4-theme-preset-popover')).toBeNull();
      const miniPop = document.body.querySelector<HTMLElement>(
        '.v4-theme-preset-popover.is-fixed-portal',
      );
      expect(miniPop).toBeTruthy();
      expect(miniPop!.parentElement).toBe(document.body);
      expect(miniTrigger!.getAttribute('aria-expanded')).toBe('true');
      expect(parseFloat(miniPop!.style.left)).toBeGreaterThanOrEqual(8);
      expect(parseFloat(miniPop!.style.width)).toBeGreaterThanOrEqual(180);

      // 2) Expanded desktop footer
      act(() => {
        root.render(
          <AppShell {...makeShellProps()} sidebarCollapsed={false}>
            <div>workspace</div>
          </AppShell>,
        );
      });
      // Sidebar state transition closes prior popover cleanly
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeNull();

      const desktopFooter = container.querySelector('.v5-desktop-rail-footer') as HTMLElement;
      expect(desktopFooter).toBeTruthy();
      const footerTrigger = desktopFooter.querySelector<HTMLButtonElement>(
        'button[aria-label="切换视觉主题风格"]',
      );
      expect(footerTrigger).toBeTruthy();
      act(() => {
        footerTrigger!.click();
      });
      expect(container.querySelector('.v4-theme-preset-popover')).toBeNull();
      const footerPop = document.body.querySelector<HTMLElement>(
        '.v4-theme-preset-popover.is-fixed-portal',
      );
      expect(footerPop).toBeTruthy();
      expect(footerPop!.parentElement).toBe(document.body);

      // 3) Mobile 5-slot dock at 320px and 375px narrow viewports
      for (const width of [320, 375]) {
        mockViewport(width, 667, true);
        act(() => {
          root.render(
            <AppShell {...makeShellProps()} sidebarCollapsed={false}>
              <div>workspace</div>
            </AppShell>,
          );
        });
        act(() => {
          window.dispatchEvent(new Event('resize'));
        });

        const mobileDock = container.querySelector('.v5-mobile-icon-dock') as HTMLElement;
        expect(mobileDock).toBeTruthy();
        expect(mobileDock.children).toHaveLength(5);
        const dockTrigger = mobileDock.querySelector<HTMLButtonElement>(
          'button[aria-label="切换视觉主题风格"]',
        );
        expect(dockTrigger).toBeTruthy();
        act(() => {
          dockTrigger!.click();
        });

        expect(container.querySelector('.v4-theme-preset-popover')).toBeNull();
        const mobilePop = document.body.querySelector<HTMLElement>(
          '.v4-theme-preset-popover.is-fixed-portal',
        );
        expect(mobilePop).toBeTruthy();
        expect(mobilePop!.parentElement).toBe(document.body);
        const left = parseFloat(mobilePop!.style.left);
        const popW = parseFloat(mobilePop!.style.width);
        expect(left).toBeGreaterThanOrEqual(8);
        expect(left + popW).toBeLessThanOrEqual(width - 8);

        // Close before next viewport iteration
        act(() => {
          dockTrigger!.click();
        });
        expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeNull();
      }
    });

    it('supports full theme popover keyboard navigation (Shift+Tab to mode buttons, ArrowLeft/Right, ArrowDown/Up/Home/End, boundary Tab/Shift+Tab & Escape focus restore, IME 229 guard)', () => {
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });
      const onToggleTheme = vi.fn();
      const onSelectThemePreset = vi.fn();
      const { container, root } = mountRoot();

      act(() => {
        root.render(
          <AppShell
            {...makeShellProps({ onToggleTheme, onSelectThemePreset })}
            sidebarCollapsed={false}
          >
            <div>workspace</div>
          </AppShell>,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>(
        '.v5-desktop-rail-footer button[aria-label="切换视觉主题风格"]',
      )!;
      expect(trigger).toBeTruthy();

      act(() => {
        trigger.click();
      });

      const pop = document.body.querySelector<HTMLElement>(
        '.v4-theme-preset-popover.is-fixed-portal',
      )!;
      expect(pop).toBeTruthy();

      const modeBtns = Array.from(pop.querySelectorAll<HTMLButtonElement>('.v4-theme-mode-btn'));
      expect(modeBtns).toHaveLength(2);
      expect(modeBtns[0]!.textContent).toContain('浅色');
      expect(modeBtns[1]!.textContent).toContain('深色');
      expect(modeBtns[0]!.getAttribute('aria-pressed')).toBe('true');
      expect(modeBtns[1]!.getAttribute('aria-pressed')).toBe('false');

      const radioItems = Array.from(
        pop.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
      );
      expect(radioItems.length).toBeGreaterThanOrEqual(3);
      const activeRadio = pop.querySelector<HTMLButtonElement>(
        '[role="menuitemradio"][aria-checked="true"]',
      )!;
      expect(activeRadio).toBeTruthy();
      const activeRadioIdx = radioItems.indexOf(activeRadio);
      expect(activeRadioIdx).toBeGreaterThanOrEqual(0);
      // Initial focus lands on the currently checked preset (song_zen)
      expect(document.activeElement).toBe(activeRadio);

      // Mode buttons precede menuitemradio in DOM order and are tabbable so Shift+Tab reaches them
      expect(
        Boolean(modeBtns[1]!.compareDocumentPosition(radioItems[0]!) & Node.DOCUMENT_POSITION_FOLLOWING),
      ).toBe(true);
      expect(modeBtns[0]!.disabled).toBe(false);
      expect(modeBtns[1]!.disabled).toBe(false);

      // Shift+Tab from first menuitemradio must NOT be prevented or close popover so browser moves focus to .v4-theme-mode-btn
      act(() => {
        radioItems[0]!.focus();
      });
      const shiftTabToMode = dispatchKey(radioItems[0]!, 'Tab', { shiftKey: true });
      expect(shiftTabToMode.defaultPrevented).toBe(false);
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeTruthy();

      // ArrowLeft / ArrowRight navigate between 浅色 and 深色 mode buttons
      act(() => {
        modeBtns[0]!.focus();
      });
      dispatchKey(modeBtns[0]!, 'ArrowRight');
      expect(document.activeElement).toBe(modeBtns[1]);
      dispatchKey(modeBtns[1]!, 'ArrowLeft');
      expect(document.activeElement).toBe(modeBtns[0]);

      // Clicking inactive mode toggles theme; clicking active mode is a no-op
      act(() => {
        modeBtns[0]!.click();
      });
      expect(onToggleTheme).not.toHaveBeenCalled();
      act(() => {
        modeBtns[1]!.click();
      });
      expect(onToggleTheme).toHaveBeenCalledTimes(1);

      // ArrowDown from mode button jumps into active menuitemradio; ArrowDown/Up/Home/End cycle presets
      act(() => {
        modeBtns[0]!.focus();
      });
      dispatchKey(modeBtns[0]!, 'ArrowDown');
      expect(document.activeElement).toBe(activeRadio);

      dispatchKey(activeRadio, 'ArrowDown');
      expect(document.activeElement).toBe(radioItems[(activeRadioIdx + 1) % radioItems.length]);

      dispatchKey(document.activeElement!, 'End');
      expect(document.activeElement).toBe(radioItems[radioItems.length - 1]);

      // Wrap around forward & backward
      dispatchKey(radioItems[radioItems.length - 1]!, 'ArrowDown');
      expect(document.activeElement).toBe(radioItems[0]);

      dispatchKey(radioItems[0]!, 'ArrowUp');
      expect(document.activeElement).toBe(radioItems[radioItems.length - 1]);

      dispatchKey(radioItems[radioItems.length - 1]!, 'Home');
      expect(document.activeElement).toBe(radioItems[0]);

      // IME keyCode 229 / isComposing must NOT navigate or close
      dispatchKey(radioItems[0]!, 'ArrowDown', { keyCode: 229 });
      expect(document.activeElement).toBe(radioItems[0]);
      dispatchKey(window, 'Escape', { keyCode: 229 });
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeTruthy();
      dispatchKey(window, 'Escape', { isComposing: true });
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeTruthy();

      // Boundary Shift+Tab on first mode button closes popover and restores focus to trigger
      act(() => {
        modeBtns[0]!.focus();
      });
      const boundaryShiftTab = dispatchKey(modeBtns[0]!, 'Tab', { shiftKey: true });
      expect(boundaryShiftTab.defaultPrevented).toBe(true);
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Re-open -> Boundary forward Tab on last menuitemradio closes popover and restores focus to trigger
      act(() => {
        trigger.click();
      });
      const pop2 = document.body.querySelector<HTMLElement>(
        '.v4-theme-preset-popover.is-fixed-portal',
      )!;
      const radios2 = Array.from(pop2.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
      act(() => {
        radios2[radios2.length - 1]!.focus();
      });
      const boundaryTab = dispatchKey(radios2[radios2.length - 1]!, 'Tab');
      expect(boundaryTab.defaultPrevented).toBe(true);
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeNull();
      expect(document.activeElement).toBe(trigger);

      // Re-open -> Escape closes popover and restores focus to trigger
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeTruthy();
      dispatchKey(window, 'Escape');
      expect(document.body.querySelector('.v4-theme-preset-popover.is-fixed-portal')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });

    it('restores focus on hostMenu Escape (with mobile drawer Escape isolation), flags .v5-quota-warn-strip.is-danger on exhausted quota, and renders online/warn/offline on .v5-mini-host-dot', () => {
      const { container, root } = mountRoot();

      // 1) Desktop hostMenu Escape closes popover and restores focus to host trigger
      mockViewport(1440, 900, false);
      const warnQuota = makeQuota({ id: 'q-warn', usedPercent: 86, status: 'warning', detail: { primaryUsedPercent: 86, windowDurationMins: 300 } });
      act(() => {
        root.render(
          <AppShell {...makeShellProps({ quotas: [warnQuota] })} sidebarCollapsed={false}>
            <div>workspace</div>
          </AppShell>,
        );
      });

      const hostTrigger = container.querySelector<HTMLButtonElement>('.v5-host-chip')!;
      expect(hostTrigger).toBeTruthy();
      act(() => {
        hostTrigger.click();
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeTruthy();
      expect(hostTrigger.getAttribute('aria-expanded')).toBe('true');

      // IME Escape does not close hostMenu
      dispatchKey(window, 'Escape', { keyCode: 229 });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeTruthy();

      // Normal Escape closes hostMenu and restores focus to host trigger
      dispatchKey(window, 'Escape');
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(hostTrigger);

      // Warning-only quota renders .v5-quota-warn-strip WITHOUT .is-danger
      const warnStrip = container.querySelector('.v5-quota-warn-strip') as HTMLElement;
      expect(warnStrip).toBeTruthy();
      expect(warnStrip.classList.contains('is-danger')).toBe(false);

      // Exhausted quota applies .v5-quota-warn-strip.is-danger
      const exhaustedQuota = makeQuota({
        id: 'q-exhausted',
        usedPercent: 100,
        status: 'exhausted',
        detail: { primaryUsedPercent: 100, windowDurationMins: 300 },
      });
      act(() => {
        root.render(
          <AppShell {...makeShellProps({ quotas: [exhaustedQuota] })} sidebarCollapsed={false}>
            <div>workspace</div>
          </AppShell>,
        );
      });
      const dangerStrip = container.querySelector('.v5-quota-warn-strip.is-danger');
      expect(dangerStrip).toBeTruthy();

      // 2) Collapsed 52px desktop mini-rail .v5-mini-host-dot states: online, warn, offline
      act(() => {
        root.render(
          <AppShell {...makeShellProps({ quotas: [] })} sidebarCollapsed={true}>
            <div>workspace</div>
          </AppShell>,
        );
      });
      expect(container.querySelector('.v5-mini-host-dot.online')).toBeTruthy();

      act(() => {
        root.render(
          <AppShell {...makeShellProps({ quotas: [warnQuota] })} sidebarCollapsed={true}>
            <div>workspace</div>
          </AppShell>,
        );
      });
      expect(container.querySelector('.v5-mini-host-dot.warn')).toBeTruthy();

      act(() => {
        root.render(
          <AppShell
            {...makeShellProps({ hosts: [makeHost({ online: false })], quotas: [] })}
            sidebarCollapsed={true}
          >
            <div>workspace</div>
          </AppShell>,
        );
      });
      expect(container.querySelector('.v5-mini-host-dot.offline')).toBeTruthy();

      // Degraded WS also yields offline dot even if host record says online
      act(() => {
        root.render(
          <AppShell
            {...makeShellProps({
              hosts: [makeHost({ online: true })],
              wsSnapshot: {
                connected: false,
                phase: 'reconnecting',
                rttMs: null,
                attempt: 3,
                degraded: true,
              },
            })}
            sidebarCollapsed={true}
          >
            <div>workspace</div>
          </AppShell>,
        );
      });
      expect(container.querySelector('.v5-mini-host-dot.offline')).toBeTruthy();

      // 3) Mobile Escape isolation: Escape closes open hostMenu without collapsing open mobile drawer
      mockViewport(375, 812, true);
      const onToggleSidebarCollapsed = vi.fn();
      act(() => {
        root.render(
          <AppShell
            {...makeShellProps({ onToggleSidebarCollapsed })}
            sidebarCollapsed={false}
          >
            <div>workspace</div>
          </AppShell>,
        );
      });
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      const mobileHostTrigger = container.querySelector<HTMLButtonElement>('.v5-host-chip')!;
      act(() => {
        mobileHostTrigger.click();
      });
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeTruthy();
      dispatchKey(window, 'Escape');
      expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(mobileHostTrigger);
      expect(onToggleSidebarCollapsed).not.toHaveBeenCalled();
    });

    it('renders OS-adaptive Ctrl+ shortcuts instead of hardcoded ⌘ on Windows and Linux platforms', () => {
      const { container, root } = mountRoot();

      for (const [platform, uaPlatform] of [
        ['Win32', 'Windows'],
        ['Linux x86_64', 'Linux'],
      ] as const) {
        mockViewport(1440, 900, false);
        mockNavigatorPlatform(platform, uaPlatform);

        // Expanded sidebar
        act(() => {
          root.render(
            <AppShell {...makeShellProps()} sidebarCollapsed={false}>
              <div>workspace</div>
            </AppShell>,
          );
        });

        const expandedKbds = Array.from(container.querySelectorAll<HTMLElement>('[data-kbd]')).map(
          (el) => el.getAttribute('data-kbd') ?? '',
        );
        expect(expandedKbds).toContain('Ctrl+B');
        expect(expandedKbds).toContain('Ctrl+K');
        expect(expandedKbds).toContain('Ctrl+,');
        expect(expandedKbds).toContain('Ctrl+/');
        for (const kbd of expandedKbds) {
          expect(kbd).not.toContain('⌘');
        }

        const settingsKbd = container.querySelector('.cc-rail-settings-btn .v3-kbd');
        expect(settingsKbd?.textContent).toBe('Ctrl+,');
        const searchJumpBtn = container.querySelector('button[aria-label="全局搜索"]');
        expect(searchJumpBtn?.getAttribute('data-kbd')).toBe('Ctrl+K');

        act(() => container.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
        const settleBtn = container.querySelector<HTMLButtonElement>(
          'button[aria-label*="结案会话"]',
        );
        expect(settleBtn?.getAttribute('title')).toContain('Ctrl+Z');
        expect(settleBtn?.getAttribute('title')).not.toContain('⌘');

        // Collapsed 52px mini-rail
        act(() => {
          root.render(
            <AppShell {...makeShellProps()} sidebarCollapsed={true}>
              <div>workspace</div>
            </AppShell>,
          );
        });

        const miniRailKbds = Array.from(
          container.querySelectorAll<HTMLElement>('.v5-desktop-mini-rail [data-kbd]'),
        ).map((el) => el.getAttribute('data-kbd') ?? '');
        expect(miniRailKbds).toEqual(expect.arrayContaining(['Ctrl+B', 'Ctrl+K', 'Ctrl+,', 'Ctrl+/']));
        for (const kbd of miniRailKbds) {
          expect(kbd).not.toContain('⌘');
        }
      }
    });
  });

  describe('ThreadSidebar Row & Menu Keyboard + Mobile Touch Boundaries', () => {
    function renderSidebar(
      overrides: Partial<Parameters<typeof ThreadSidebar>[0]> = {},
    ) {
      const { container, root } = mountRoot();
      const props: Parameters<typeof ThreadSidebar>[0] = {
        collapsed: false,
        width: 268,
        hosts: [makeHost()],
        currentHost: makeHost(),
        projects: [],
        unifiedSessions: [makeSession()],
        selection: { kind: 'new', projectId: null },
        onSelectSession: vi.fn(),
        onTogglePin: vi.fn(),
        onToggleSettle: vi.fn(),
        onRenameSession: vi.fn(),
        onSnoozeSession: vi.fn(),
        onDiscoverProjects: vi.fn(),
        onOpenAddProject: vi.fn(),
        onOpenNewTask: vi.fn(),
        onOpenJumpPalette: vi.fn(),
        onCloseMobileDrawer: vi.fn(),
        ...overrides,
      };
      act(() => {
        root.render(<ThreadSidebar {...props} />);
      });
      return { container, root, props };
    }

    it('distinguishes same-named projects even when their sessions are collapsed', () => {
      localStorage.setItem('cc_sidebar_mode_v1', 'project');
      const { container, props } = renderSidebar({
        hosts: [makeHost({ name: 'Studio' }), makeHost({ id: 'h2', name: 'Build' })],
        unifiedSessions: [
          makeSession(),
          makeSession({ key: 'task:t2', id: 't2', projectId: 'p2', hostId: 'h2' }),
        ],
      });
      const groups = container.querySelectorAll('.session-project');
      expect(groups).toHaveLength(2);
      for (const group of groups) {
        act(() => group.querySelector<HTMLButtonElement>('.v3-rail-section-head')!.click());
      }
      expect([...groups].map((g) => g.querySelector('.session-project-host')?.textContent).sort())
        .toEqual(['Build', 'Studio']);
      act(() => container.querySelector<HTMLButtonElement>('[aria-label="在 CC-AGENT · Build 新建会话"]')!.click());
      expect(props.onOpenNewTask).toHaveBeenCalledExactlyOnceWith('p2');
    });

    it('gives project groups ownership of the byline and keeps their actions scoped', () => {
      localStorage.setItem('cc_sidebar_mode_v1', 'project');
      const current = makeSession();
      const history = makeSession({
        key: 'external:local', kind: 'external', id: 'local', title: '本地回放',
      });
      const settled = makeSession({
        key: 'task:closed', id: 'closed', title: '结案记录', lifecycleState: 'settled',
      });
      const { container, props } = renderSidebar({
        unifiedSessions: [current, history, settled],
        selection: { kind: 'task', id: current.id },
      });
      const group = container.querySelector('.session-project[aria-label="CC-AGENT"]')!;
      expect(group.hasAttribute('data-current')).toBe(true);
      const heading = group.querySelector<HTMLButtonElement>('.v3-rail-section-head')!;
      expect(heading.querySelector('.v3-rail-section-count')?.textContent).toContain('2');
      expect(group.querySelector('.v3-thread-row[aria-label*="本地回放"] .session-source')?.textContent).toBe('本地历史');
      expect(group.querySelector('.v3-thread-sub')?.textContent).not.toContain('CC-AGENT');
      act(() => container.querySelector<HTMLButtonElement>('.sec-settled .v3-rail-section-head')!.click());
      expect(container.querySelector('.v3-thread-row[aria-label*="结案记录"] .v3-thread-project')?.textContent)
        .toBe('CC-AGENT');

      act(() => heading.click());
      expect(heading.getAttribute('aria-expanded')).toBe('false');
      expect(group.querySelector('.v3-thread-row')).toBeNull();
      act(() => group.querySelector<HTMLButtonElement>('.v4-project-add-btn')!.click());
      expect(props.onOpenNewTask).toHaveBeenCalledExactlyOnceWith('p1');
    });

    it('keeps loading, retry, cached rows and genuine empty results separate', async () => {
      let finish!: () => void;
      const onRetrySessions = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
      const { container, root, props } = renderSidebar({
        sessionsReady: false,
        unifiedSessions: [],
        onRetrySessions,
      });
      const render = (changes: Partial<typeof props>) => act(() => {
        root.render(<ThreadSidebar {...props} {...changes} />);
      });
      const list = container.querySelector('.v3-sidebar-scroll')!;
      expect(list.textContent).toContain('正在加载会话');
      expect(list.textContent).not.toContain('暂无会话');
      render({ sessionsError: '连接超时' });
      expect(list.querySelector('[role="alert"]')?.textContent).toContain('连接超时');
      const retry = list.querySelector('button')!;
      act(() => retry.click());
      expect(list.querySelector('[role="status"]')?.textContent).toContain('正在加载会话');
      expect(list.querySelector('button')).toBeNull();
      await act(async () => { finish(); });
      expect(onRetrySessions).toHaveBeenCalledTimes(1);
      render({ sessionsReady: true });
      expect(list.textContent).toContain('暂无会话');
      render({ sessionsError: '网络异常', unifiedSessions: [makeSession()] });
      expect(list.querySelector('.v3-thread-row')).toBeTruthy();
      expect(list.querySelector('[role="alert"]')).toBeNull();
    });

    it('keeps host/engine filters local and folds only after intentional list scroll', () => {
      const first = makeSession({ id: 'first', key: 'task:first', title: '合并', status: 'waiting_approval' });
      const last = makeSession({ id: 'last', key: 'task:last', title: '合并', status: 'failed' });
      const onChangeHostFilter = vi.fn();
      const onOpenJumpPalette = vi.fn();
      const { container } = renderSidebar({
        onChangeHostFilter,
        onOpenJumpPalette,
        hosts: [makeHost(), makeHost({ id: 'h2' })],
        hostFilterId: 'h1',
        unifiedSessions: [
          first,
          makeSession({ ...first, key: 'task:other', id: 'other', harness: 'claude' }),
          makeSession({ ...first, key: 'task:remote', id: 'remote', hostId: 'h2' }),
          last,
          makeSession({ ...first, key: 'task:unrelated', id: 'unrelated', title: '发布' }),
          makeSession({ ...first, key: 'task:closed', id: 'closed', lifecycleState: 'settled' }),
        ],
      });
      const click = (selector: string) => act(() => container.querySelector<HTMLButtonElement>(selector)!.click());
      const scroll = container.querySelector<HTMLDivElement>('.v3-sidebar-scroll')!;
      Object.defineProperties(scroll, { scrollHeight: { value: 800 }, clientHeight: { value: 260 } });
      const panel = container.querySelector<HTMLDivElement>('.session-filters')!;
      const scrollTo = (top: number) => act(() => {
        scroll.scrollTop = top;
        scroll.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      const wheel = () => act(() => scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: 32, bubbles: true })));
      const visibleRowCount = () => container.querySelectorAll('.v3-thread-row').length;
      expect(container.querySelector('.v3-search-box input')).toBeNull();
      click('[aria-label="全局搜索"]');
      expect(onOpenJumpPalette).toHaveBeenCalledOnce();
      expect(container.querySelector('.cc-sidebar-inbox-badge')).toBeNull();
      click('.cc-sidebar-filter-toggle');
      expect(container.querySelector('.v3-inbox-triage-bar')).toBeNull();
      const [host, engine] = panel.querySelectorAll('select');
      expect(host?.value).toBe('h1');
      act(() => {
        engine!.value = 'codex';
        engine!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(visibleRowCount()).toBe(3);
      expect(container.querySelector('.cc-sidebar-filter-badge')?.textContent).toBe('2');
      scrollTo(112);
      expect(panel.hidden).toBe(false);
      wheel();
      scrollTo(150);
      expect(panel.hidden).toBe(false);
      wheel();
      scrollTo(160);
      expect(panel.hidden).toBe(true);
      expect(scroll.scrollTop).toBe(160);
      expect(container.querySelector('.cc-sidebar-filter-badge')?.textContent).toBe('2');
      expect(visibleRowCount()).toBe(3);
      click('.cc-sidebar-filter-toggle');
      expect(panel.querySelectorAll('select')[1]?.value).toBe('codex');
      click('.cc-sidebar-filter-reset');
      expect(visibleRowCount()).toBe(4);
      expect(onChangeHostFilter).toHaveBeenCalledWith(null);
    });

    it('folds the filter panel after a touch scroll through the drawer touch guard', () => {
      mockViewport(320, 640, true);
      const { container } = renderSidebar();
      const toggle = container.querySelector<HTMLButtonElement>('.cc-sidebar-filter-toggle')!;
      const scroller = container.querySelector<HTMLDivElement>('.v3-sidebar-scroll')!;
      Object.defineProperties(scroller, { scrollHeight: { value: 800 }, clientHeight: { value: 260 } });
      act(() => toggle.click());
      act(() => {
        scroller.dispatchEvent(makeTouchEvent('touchstart', 100, 230));
        scroller.dispatchEvent(makeTouchEvent('touchmove', 100, 170));
        scroller.scrollTop = 60;
        scroller.dispatchEvent(new Event('scroll'));
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(scroller.scrollTop).toBe(60);
    });

    it('distinguishes the five execution states, unread attention and settlement independently', () => {
      const states = [
        ['waiting_approval', '待审批'],
        ['plan_review', '计划待确认'],
        ['review', '待审查'],
        ['completed', '已完成'],
        ['failed', '失败'],
      ] as const;
      const sessions = states.map(([status], index) => makeSession({
        id: status, key: 'task:' + status, status, title: '同名回放',
        projectLabel: index % 2 ? 'Relay CLI' : 'Atlas Web',
      }));
      const { container, root, props } = renderSidebar({ unifiedSessions: sessions });
      const attentionRowCount = () => container.querySelectorAll('.v3-thread-row.is-attention').length;
      expect(attentionRowCount()).toBe(4);
      expect(container.querySelectorAll('.sec-needs_you .v3-thread-row')).toHaveLength(2);
      for (const [status, label] of states) {
        const row = container.querySelector(`.v3-thread-row[aria-label*="${label}"]`)!;
        expect(row.querySelector('.v3-thread-status')?.textContent).toBe(label);
        expect(row.querySelector('.v3-thread-project')?.textContent).toBe(sessions.find(s => s.status === status)?.projectLabel);
      }
      const update = (items: UnifiedSessionItem[]) => act(() => root.render(
        <ThreadSidebar {...props} unifiedSessions={items} />,
      ));
      update(sessions.map(item => ({ ...item, unread: item.status === 'completed' })));
      expect(attentionRowCount()).toBe(5);
      expect(container.querySelectorAll('.sec-needs_you .v3-thread-row')).toHaveLength(2);
      update(sessions.map(item => ({ ...item, lifecycleState: item.status === 'review' ? 'settled' : 'active' })));
      expect(attentionRowCount()).toBe(3);
    });

    it('updates the leading mark and spoken state together for a live session', () => {
      const session = makeSession();
      const { root, props, container } = renderSidebar({ unifiedSessions: [session] });
      function update(changes: Partial<UnifiedSessionItem>, expected: string, label: string) {
        const item = { ...session, ...changes };
        act(() => root.render(<ThreadSidebar {...props} unifiedSessions={[item]} />));
        const row = container.querySelector('.v3-thread-row')!;
        expect(row.getAttribute('aria-label')).toContain(label);
        expect(row.querySelector('.v3-thread-status')?.getAttribute('data-status')).toBe(expected);
        expect(row.querySelectorAll('.session-mark svg')).toHaveLength(1);
      }
      update({ status: 'queued' }, 'queued', '排队中');
      update({ status: 'plan_review', activeWriting: true }, 'plan_review', '计划待确认');
      update({ status: 'completed', activeWriting: true }, 'running', '运行中');
      update({ status: 'cancelled', activeWriting: true }, 'cancelled', '已取消');
      update({ kind: 'external', status: 'external' }, 'external', '本地续聊');
    });

    it('keeps the byline stable for duplicate titles and announces quiet completion on touch', () => {
      mockViewport(320, 640, true);
      const sessions = [
        makeSession({ title: '合并前检查', status: 'completed', projectLabel: 'Atlas' }),
        makeSession({ id: 't2', key: 'task:t2', title: '合并前检查', status: 'waiting_approval', projectLabel: 'Relay' }),
      ];
      const { container, props } = renderSidebar({ unifiedSessions: sessions });
      const done = container.querySelector('.v3-thread-row[aria-label*="已完成"]')!;
      const pending = container.querySelector('.v3-thread-row[aria-label*="待审批"]')!;

      expect(done.querySelector('.session-mark svg')?.getAttribute('aria-hidden')).toBe('true');
      expect(done.querySelector('.v3-thread-top .v3-thread-status')).toBeNull();
      expect(done.querySelector('.v3-thread-sub .v3-thread-project')?.textContent).toBe('Atlas');
      expect(done.querySelector('.session-source')).toBeNull();
      expect(done.querySelector('.v3-thread-status')?.classList.contains('cc-sr-only')).toBe(true);
      expect(pending.querySelector('.v3-thread-status')?.classList.contains('cc-sr-only')).toBe(false);
      expect(pending.querySelector('.v3-thread-sub .v3-thread-project')?.textContent).toBe('Relay');

      const time = done.querySelector<HTMLTimeElement>('.v3-thread-time')!;
      expect(time.getAttribute('datetime')).toBe(sessions[0]!.updatedAt);
      act(() => time.click());
      expect(props.onSelectSession).toHaveBeenCalledTimes(1);
      act(() => done.parentElement!.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
      expect(props.onSelectSession).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('.v3-thread-action-sheet-title')?.textContent).toBe('合并前检查');
    });

    it('retains selected, unread and failed signals with a long branch and complete details on touch', () => {
      mockViewport(320, 640, true);
      const item = makeSession({
        status: 'failed',
        unread: true,
        title: '合并前检查'.repeat(16),
        projectLabel: 'Atlas',
        role: 'implementer',
        parentTitle: '验收',
        supersededAttempts: 2,
      });
      const { container } = renderSidebar({
        selection: { kind: 'task', id: item.id },
        unifiedSessions: [item],
      });
      const row = container.querySelector<HTMLElement>('.v3-thread-row')!;
      expect(row.getAttribute('aria-current')).toBe('true');
      expect(row.getAttribute('aria-label')).toContain('未读');
      expect(row.querySelector('.v3-thread-unread')).toBeTruthy();
      expect(row.querySelector('.v3-thread-status')?.textContent).toBe('失败');
      expect(row.querySelector('.v3-thread-project')?.textContent).toBe('Atlas');
      act(() => row.parentElement!.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
      expect(document.body.querySelector('.v3-thread-action-sheet-title')?.textContent).toBe(item.title);
      const details = document.body.querySelector('.v3-thread-action-sheet-sub')!.textContent;
      expect(details).toContain('实现');
      expect(details).toContain('父任务 验收');
      expect(details).toContain('已合并 2 次重试');
    });

    it.each([false, true])('keeps the reading surface and explicit actions separate (touch: %s)', (touch) => {
      mockViewport(touch ? 320 : 1280, 800, touch);
      const { container, props } = renderSidebar();
      const row = container.querySelector<HTMLElement>('.v3-thread-row')!;
      expect(row.querySelector('button')).toBeNull();
      expect(container.querySelector('.v3-thread-actions')).toBeNull();

      for (const selector of ['.v3-thread-title', '.v3-thread-time', '.v3-thread-sub']) {
        const content = row.querySelector<HTMLElement>(selector)!;
        act(() => content.click());
      }
      expect(props.onSelectSession).toHaveBeenCalledTimes(3);
      expect(props.onTogglePin).not.toHaveBeenCalled();
      expect(props.onToggleSettle).not.toHaveBeenCalled();

      const more = row.parentElement!.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!;
      act(() => more.click());
      expect(props.onSelectSession).toHaveBeenCalledTimes(3);
      if (touch) {
        expect(document.body.querySelector('.v3-thread-action-sheet-title')).toBeTruthy();
      } else {
        expect(more.getAttribute('aria-expanded')).toBe('true');
        const actions = row.parentElement!.querySelector<HTMLElement>('.v3-thread-actions')!;
        expect(actions.querySelector('button[aria-pressed]')).toBeTruthy();
        expect(row.contains(actions)).toBe(false);
        const key = dispatchKey(actions.querySelector('button')!, 'Escape');
        expect(key.defaultPrevented).toBe(true);
        expect(container.querySelector('.v3-thread-actions')).toBeNull();
        expect(document.activeElement).toBe(more);
      }
    });

    it.each([false, true])('identifies the owner of a same-titled restart and invokes only that task (touch: %s)', async (touch) => {
      mockViewport(touch ? 320 : 1280, touch ? 640 : 800, touch);
      const unifiedSessions = [
        makeSession({ title: '合并前检查', status: 'failed', projectLabel: 'Atlas Web' }),
        makeSession({ key: 'task:t2', id: 't2', title: '合并前检查', status: 'failed', projectId: 'p2', projectLabel: 'Relay CLI' }),
      ];
      const onRestartThread = vi.fn();
      const { container, props } = renderSidebar({
        unifiedSessions, onRestartThread, hosts: [makeHost({ name: 'Build 02' })],
      });
      const row = container.querySelector<HTMLElement>('.v3-thread-row[aria-label*="Relay CLI"]')!;
      const card = row.parentElement!;
      const trigger = card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!;
      expect(trigger.getAttribute('aria-label')).toContain('Relay CLI');
      act(() => trigger.click());
      if (touch) {
        expect(document.body.querySelector('.v3-thread-action-sheet-sub')?.textContent).toContain('Relay CLI');
      }
      const action = touch
        ? document.body.querySelector<HTMLButtonElement>('.v3-thread-action-sheet-row[aria-label^="重启并恢复会话"]')!
        : card.querySelector<HTMLButtonElement>('.v3-restart-chip')!;
      expect(action.getAttribute('aria-label')).toBe('重启并恢复会话「合并前检查」 · Relay CLI · Build 02');
      await act(async () => action.click());
      expect(onRestartThread).toHaveBeenCalledTimes(1);
      expect(onRestartThread).toHaveBeenCalledWith(unifiedSessions[1]);
      expect(props.onSelectSession).not.toHaveBeenCalled();
    });

    it('isolates action button Enter/Space from row selection and guards IME 229/isComposing on row keydown', () => {
      mockViewport(1440, 900, false);
      const onSelectSession = vi.fn();
      const onTogglePin = vi.fn();
      const onToggleSettle = vi.fn();
      const { container } = renderSidebar({
        onSelectSession,
        onTogglePin,
        onToggleSettle,
      });

      const row = container.querySelector<HTMLElement>('.v3-thread-row')!;
      expect(row).toBeTruthy();

      const card = row.parentElement!;
      act(() => card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
      const actionButtons = Array.from(
        card.querySelectorAll<HTMLButtonElement>('.v3-thread-actions > button, .v3-snooze-wrap > button'),
      );
      expect(actionButtons).toHaveLength(5); // Details, Rename, Pin, Snooze, Settle
      expect(actionButtons[0].getAttribute('aria-label')).toContain('会话详情');

      // Pressing Enter or Space on any action button must NOT hijack to onSelectSession
      for (const btn of actionButtons) {
        act(() => {
          btn.focus();
        });
        const enterEv = dispatchKey(btn, 'Enter');
        const spaceEv = dispatchKey(btn, ' ');
        expect(enterEv.defaultPrevented).toBe(false);
        expect(spaceEv.defaultPrevented).toBe(false);
      }
      expect(onSelectSession).not.toHaveBeenCalled();

      // Clicking Pin & Settle activates their own callbacks without selecting row
      const pinBtn = card.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
      const settleBtn = card.querySelector<HTMLButtonElement>('button[aria-label*="结案会话"]')!;
      act(() => {
        pinBtn.click();
        settleBtn.click();
      });
      expect(onTogglePin).toHaveBeenCalledTimes(1);
      expect(onToggleSettle).toHaveBeenCalledTimes(1);
      expect(onSelectSession).not.toHaveBeenCalled();

      // IME keyCode 229 and isComposing on outer row must NOT select session
      act(() => {
        row.focus();
      });
      dispatchKey(row, 'Enter', { keyCode: 229 });
      dispatchKey(row, 'Enter', { isComposing: true });
      dispatchKey(row, ' ', { keyCode: 229 });
      expect(onSelectSession).not.toHaveBeenCalled();

      // Non-IME Enter / Space directly on focused row DOES select session
      const rowEnter = dispatchKey(row, 'Enter');
      expect(rowEnter.defaultPrevented).toBe(true);
      expect(onSelectSession).toHaveBeenCalledTimes(1);
      const rowSpace = dispatchKey(row, ' ');
      expect(rowSpace.defaultPrevented).toBe(true);
      expect(onSelectSession).toHaveBeenCalledTimes(2);
    });

    it('keeps native title off outer .v3-thread-row (on .v3-thread-title instead) and ensures ARIA labels without data-tip+title conflicts', () => {
      mockViewport(1440, 900, false);
      const session = makeSession({ title: 'Audit ARIA attributes', pinned: true });
      const { container } = renderSidebar({ unifiedSessions: [session] });

      const row = container.querySelector<HTMLElement>('.v3-thread-row')!;
      expect(row.getAttribute('title')).toBeNull();

      const titleSpan = row.querySelector<HTMLElement>('.v3-thread-title')!;
      expect(titleSpan.getAttribute('title')).toBe('Audit ARIA attributes');

      const card = row.parentElement!;
      act(() => card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
      const renameBtn = card.querySelector<HTMLButtonElement>('button[aria-label="重命名会话「Audit ARIA attributes」"]');
      const pinBtn = card.querySelector<HTMLButtonElement>('button[aria-label="取消置顶会话「Audit ARIA attributes」"]');
      const snoozeBtn = card.querySelector<HTMLButtonElement>('button[aria-label="延后提醒「Audit ARIA attributes」"]');
      const settleBtn = card.querySelector<HTMLButtonElement>('button[aria-label="结案会话「Audit ARIA attributes」"]');

      expect(renameBtn).toBeTruthy();
      expect(pinBtn).toBeTruthy();
      expect(pinBtn!.getAttribute('aria-pressed')).toBe('true');
      expect(snoozeBtn).toBeTruthy();
      expect(snoozeBtn!.getAttribute('aria-haspopup')).toBe('menu');
      expect(snoozeBtn!.getAttribute('aria-expanded')).toBe('false');
      expect(settleBtn).toBeTruthy();

      // No button or element inside the card may have BOTH data-tip and title simultaneously
      const rowInteractiveEls = Array.from(card.querySelectorAll<HTMLElement>('[data-tip], [title], button'));
      for (const el of rowInteractiveEls) {
        const hasTip = Boolean(el.getAttribute('data-tip'));
        const hasTitle = Boolean(el.getAttribute('title'));
        expect(hasTip && hasTitle).toBe(false);
      }
    });

    it('portals .v3-snooze-menu and .v3-thread-ctx-menu with menuitem keyboard cycling, Tab/Escape focus restore, and mutual exclusivity', () => {
      mockViewport(1440, 900, false);
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        cb(0);
        return 1;
      });
      const { container } = renderSidebar();

      const row = container.querySelector<HTMLElement>('.v3-thread-row')!;
      const card = row.parentElement!;
      act(() => card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
      const snoozeBtn = card.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;

      // 1) Open portaled .v3-snooze-menu
      act(() => {
        snoozeBtn.click();
      });
      expect(snoozeBtn.getAttribute('aria-expanded')).toBe('true');
      expect(container.querySelector('.v3-snooze-menu')).toBeNull();
      const snoozeMenu = document.body.querySelector<HTMLElement>('.v3-snooze-menu.is-portaled')!;
      expect(snoozeMenu).toBeTruthy();
      expect(snoozeMenu.getAttribute('role')).toBe('menu');

      const snoozeItems = Array.from(snoozeMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      expect(snoozeItems.length).toBeGreaterThanOrEqual(3);
      expect(document.activeElement).toBe(snoozeItems[0]);

      // ArrowDown / ArrowUp / Home / End wrap-around focus cycling
      dispatchKey(snoozeItems[0]!, 'ArrowDown');
      expect(document.activeElement).toBe(snoozeItems[1]);
      dispatchKey(snoozeItems[1]!, 'End');
      expect(document.activeElement).toBe(snoozeItems[snoozeItems.length - 1]);
      dispatchKey(snoozeItems[snoozeItems.length - 1]!, 'ArrowDown');
      expect(document.activeElement).toBe(snoozeItems[0]);
      dispatchKey(snoozeItems[0]!, 'ArrowUp');
      expect(document.activeElement).toBe(snoozeItems[snoozeItems.length - 1]);
      dispatchKey(snoozeItems[snoozeItems.length - 1]!, 'Home');
      expect(document.activeElement).toBe(snoozeItems[0]);

      // Tab closes snooze menu and restores focus to trigger
      const snoozeTab = dispatchKey(snoozeItems[0]!, 'Tab');
      expect(snoozeTab.defaultPrevented).toBe(true);
      expect(document.body.querySelector('.v3-snooze-menu')).toBeNull();
      expect(document.activeElement).toBe(snoozeBtn);

      // Re-open -> Escape closes snooze menu and restores focus to trigger
      act(() => {
        snoozeBtn.click();
      });
      expect(document.body.querySelector('.v3-snooze-menu')).toBeTruthy();
      dispatchKey(window, 'Escape');
      expect(document.body.querySelector('.v3-snooze-menu')).toBeNull();
      expect(document.activeElement).toBe(snoozeBtn);

      // 2) Mutual exclusivity: opening context menu closes open snooze menu
      act(() => {
        snoozeBtn.click();
      });
      expect(document.body.querySelector('.v3-snooze-menu')).toBeTruthy();
      act(() => {
        row.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }),
        );
      });
      expect(document.body.querySelector('.v3-snooze-menu')).toBeNull();
      const ctxMenu = document.body.querySelector<HTMLElement>('.v3-thread-ctx-menu')!;
      expect(ctxMenu).toBeTruthy();
      expect(ctxMenu.getAttribute('role')).toBe('menu');

      const ctxItems = Array.from(ctxMenu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      expect(ctxItems.length).toBeGreaterThanOrEqual(4);
      expect(document.activeElement).toBe(ctxItems[0]);

      // Keyboard cycling on context menu
      dispatchKey(ctxItems[0]!, 'ArrowDown');
      expect(document.activeElement).toBe(ctxItems[1]);
      dispatchKey(ctxItems[1]!, 'End');
      expect(document.activeElement).toBe(ctxItems[ctxItems.length - 1]);
      dispatchKey(ctxItems[ctxItems.length - 1]!, 'ArrowDown');
      expect(document.activeElement).toBe(ctxItems[0]);
      dispatchKey(ctxItems[0]!, 'ArrowUp');
      expect(document.activeElement).toBe(ctxItems[ctxItems.length - 1]);
      dispatchKey(ctxItems[ctxItems.length - 1]!, 'Home');
      expect(document.activeElement).toBe(ctxItems[0]);

      // Reverse mutual exclusivity: clicking snooze closes context menu
      act(() => {
        snoozeBtn.click();
      });
      expect(document.body.querySelector('.v3-thread-ctx-menu')).toBeNull();
      expect(document.body.querySelector('.v3-snooze-menu')).toBeTruthy();

      // Context menu Tab & Escape restore focus to row trigger
      act(() => {
        row.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }),
        );
      });
      const ctx2 = document.body.querySelector<HTMLElement>('.v3-thread-ctx-menu')!;
      const ctx2Items = Array.from(ctx2.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      dispatchKey(ctx2Items[0]!, 'Tab');
      expect(document.body.querySelector('.v3-thread-ctx-menu')).toBeNull();
      expect(document.activeElement).toBe(row);

      act(() => {
        row.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 }),
        );
      });
      expect(document.body.querySelector('.v3-thread-ctx-menu')).toBeTruthy();
      dispatchKey(window, 'Escape');
      expect(document.body.querySelector('.v3-thread-ctx-menu')).toBeNull();
      expect(document.activeElement).toBe(row);
    });

    it('enforces mobile drawer touch boundaries (aside touchmove >10px cancels 480ms long-press, left-swipe closes drawer unless started on input, visible 新建项目 CTA, offline Sync DisabledHint)', () => {
      vi.useFakeTimers();
      mockViewport(375, 812, true);
      const onCloseMobileDrawer = vi.fn();
      const offlineHost = makeHost({ online: false });

      const { container } = renderSidebar({
        hosts: [offlineHost],
        currentHost: offlineHost,
        onCloseMobileDrawer,
      });

      const aside = container.querySelector<HTMLElement>('aside.v3-sidebar')!;
      expect(aside).toBeTruthy();

      // The drawer uses the full A label at both phone widths
      const addProjLabel = container.querySelector('.v4-sidebar-add-proj-btn .cc-sidebar-sec-label');
      expect(addProjLabel?.textContent).toBe('新建项目');

      // Mobile Sync button inside filter fold wraps offline state in <DisabledHint>
      const filterBtn = container.querySelector<HTMLButtonElement>('.cc-sidebar-filter-toggle')!;
      act(() => {
        filterBtn.click();
      });
      const mobileSyncWrap = container.querySelector<HTMLElement>(
        '.v5-mobile-filter-fold .cc-disabled-hint-wrap',
      );
      expect(mobileSyncWrap).toBeTruthy();
      expect(mobileSyncWrap!.getAttribute('data-tip')).toContain('当前宿主机离线');
      const mobileSyncBtn = mobileSyncWrap!.querySelector<HTMLButtonElement>('.v4-sidebar-sync-btn');
      expect(mobileSyncBtn).toBeTruthy();
      expect(mobileSyncBtn!.disabled).toBe(true);

      // Tapping DisabledHint wrapper surfaces the touch explanation tooltip
      act(() => {
        mobileSyncWrap!.click();
      });
      const touchTip = mobileSyncWrap!.querySelector('.cc-disabled-touch-tip');
      expect(touchTip?.textContent).toContain('当前宿主机离线');

      // Touch moving > 10px on <aside> cancels pending 480ms row long-press timer (even when attachTouchScrollGuard stops propagation!)
      const row = container.querySelector<HTMLElement>('.v3-thread-row')!;
      act(() => {
        row.dispatchEvent(makeTouchEvent('touchstart', 120, 200));
      });
      act(() => {
        row.dispatchEvent(makeTouchEvent('touchmove', 120, 218)); // 18px vertical scroll > 10px
      });
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(document.body.querySelector('.v3-thread-action-sheet')).toBeNull();
      act(() => {
        row.dispatchEvent(makeTouchEvent('touchend', 120, 218));
      });

      // Control: stationary press >= 480ms DOES open Thread Action Sheet
      act(() => {
        row.dispatchEvent(makeTouchEvent('touchstart', 120, 200));
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(document.body.querySelector('.v3-thread-action-sheet')).toBeTruthy();
      const closeSheetBtn = document.body.querySelector<HTMLButtonElement>(
        'button[aria-label="关闭会话操作"]',
      )!;
      act(() => {
        closeSheetBtn.click();
      });
      expect(document.body.querySelector('.v3-thread-action-sheet')).toBeNull();

      // A selector gesture is isolated from the drawer swipe
      const searchInput = aside.querySelector<HTMLSelectElement>('.cc-sidebar-filter-fields select')!;
      expect(searchInput).toBeTruthy();
      act(() => {
        searchInput.dispatchEvent(makeTouchEvent('touchstart', 240, 120));
        searchInput.dispatchEvent(makeTouchEvent('touchmove', 140, 122));
        searchInput.dispatchEvent(makeTouchEvent('touchend', 140, 122));
      });
      expect(onCloseMobileDrawer).not.toHaveBeenCalled();

      // Left-swipe on <aside> closes mobile drawer
      act(() => {
        aside.dispatchEvent(makeTouchEvent('touchstart', 240, 300));
        aside.dispatchEvent(makeTouchEvent('touchmove', 160, 304)); // dx = -80 <= -56, dy = 4 < 32
        aside.dispatchEvent(makeTouchEvent('touchend', 160, 304));
      });
      expect(onCloseMobileDrawer).toHaveBeenCalledTimes(1);
    });
  });

  describe('CSS & Theme Craft Assertions (theme.css)', () => {
    const css = fs
      .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('defines semantic token rules for theme mode switch, portaled theme popover, and mini-rail host dot', () => {
      const segMatch = css.match(/\.v4-theme-mode-seg\s*\{([^}]+)\}/);
      expect(segMatch?.[1]).toContain('var(--well)');

      const modeBtnMatch = css.match(/\.v4-theme-mode-btn\s*\{([^}]+)\}/);
      expect(modeBtnMatch).toBeTruthy();

      const modeBtnActiveMatch = css.match(/\.v4-theme-mode-btn\.active\s*\{([^}]+)\}/);
      expect(modeBtnActiveMatch?.[1]).toContain('var(--raised)');

      const fixedPortalMatch = css.match(/\.v4-theme-preset-popover\.is-fixed-portal\s*\{([^}]+)\}/);
      expect(fixedPortalMatch?.[1]).toContain('position: fixed !important;');
      expect(fixedPortalMatch?.[1]).toContain('overscroll-behavior: contain;');

      expect(css).toMatch(/\.v5-mini-host-dot\s*\{[^}]*\}/);
      expect(css).toMatch(/\.v5-mini-host-dot\.online\s*\{[^}]*var\(--green\)/);
      expect(css).toMatch(/\.v5-mini-host-dot\.warn\s*\{[^}]*var\(--amber\)/);
      expect(css).toMatch(/\.v5-mini-host-dot\.offline\s*\{[^}]*var\(--red\)/);
    });

    it('forbids hardcoded #2f855a on .v5-menu-host-pip and raw rgba(164, 59, 46 on sidebar/mobile status strips', () => {
      const hostPipBlocks = [...css.matchAll(/\.v5-menu-host-pip(?:\.offline)?\s*\{([^}]+)\}/g)].map(
        (m) => m[1] ?? '',
      );
      expect(hostPipBlocks.length).toBeGreaterThanOrEqual(2);
      for (const body of hostPipBlocks) {
        expect(body.toLowerCase()).not.toContain('#2f855a');
      }
      expect(hostPipBlocks.join('\n')).toContain('var(--green)');
      expect(hostPipBlocks.join('\n')).toContain('var(--red)');

      const semanticDangerSelectors = [
        /\.v5-host-chip\.offline\s*\{([^}]+)\}/g,
        /\.v5-quota-warn-strip(?:\.is-danger)?\s*\{([^}]+)\}/g,
        /\.v5-mobile-attention-strip\s*\{([^}]+)\}/g,
      ];
      for (const rx of semanticDangerSelectors) {
        const matches = [...css.matchAll(rx)];
        expect(matches.length).toBeGreaterThanOrEqual(1);
        for (const m of matches) {
          expect(m[1]).not.toMatch(/rgba\(\s*164\s*,\s*59\s*,\s*46/i);
        }
      }
      expect(css).toMatch(/\.v5-quota-warn-strip\.is-danger\s*\{[^}]*var\(--redline\)[^}]*var\(--redwash\)/s);
    });

    it('preserves DisabledHint pointer-events passthrough, keyboard :focus-visible rules, and coarse-pointer theme mode touch targets', () => {
      expect(css).toMatch(
        /\.cc-disabled-hint-wrap\s*>\s*button:disabled\s*\{\s*pointer-events:\s*none;\s*\}/,
      );

      // Consolidated :focus-visible rules
      expect(css).toContain('.v4-theme-mode-btn:focus-visible');
      expect(css).toContain('.v5-quota-warn-strip:focus-visible');
      expect(css).toContain('.v3-thread-row:focus-visible');
      expect(css).toContain('.v3-thread-action-btn:focus-visible');
      expect(css).toContain('.v3-snooze-menu button:focus-visible');
      expect(css).toContain('.v3-thread-ctx-menu .v3-session-more-item:focus-visible');

      // Coarse-pointer .v4-theme-mode-btn touch target >= 36px & touch-action: manipulation
      const coarseBlocks = [
        ...css.matchAll(
          /@media\s*\(hover:\s*none\)\s*,\s*\(pointer:\s*coarse\)\s*\{([\s\S]*?)\n\}/g,
        ),
      ].map((m) => m[1] ?? '');
      const matchingModeRule = coarseBlocks
        .map((blk) => blk.match(/\.v4-theme-mode-btn\s*\{([^}]+)\}/)?.[1] ?? '')
        .find((body) => body.length > 0);
      expect(matchingModeRule).toBeTruthy();
      expect(matchingModeRule).toContain('min-height: 36px;');
      expect(matchingModeRule).toContain('touch-action: manipulation;');
    });
  });
});
