// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from './AppShell';
import { AssistantMessageActions, UserMessageActions } from '../../features/workbench/timeline/MessageActions';

function mockViewport(width: number, coarse: boolean) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  window.matchMedia = vi.fn((q: string) => {
    const matchesMax = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMax || matchesPointer,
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

function makeBaseShellProps() {
  const now = new Date().toISOString();
  return {
    user: {
      id: 'u1',
      username: 'gordon',
      displayName: 'Gordon',
      preferences: {
        theme: 'light' as const,
        themePreset: 'song_zen' as const,
        defaultCloneRootWindows: 'E:/githome',
        defaultCloneRootMac: '~/githome',
        dndEnabled: false,
        dndStart: '23:00',
        dndEnd: '08:00',
      },
      createdAt: now,
    },
    theme: 'light' as const,
    themePreset: 'song_zen' as const,
    wsSnapshot: { connected: true, phase: 'connected' as const, rttMs: 28, attempt: 0, degraded: false },
    hosts: [
      {
        id: 'h1',
        name: 'DESKTOP-Q6CO5U9',
        os: 'win32',
        arch: 'x64',
        version: '0.3.7',
        online: true,
        lastSeenAt: now,
        lastAckSeq: 1,
        metrics: {},
        clis: [{ kind: 'codex' as const, installed: true, version: '1.0.0' }],
        cloneRoot: 'E:/githome',
        revokedAt: null,
        createdAt: now,
      },
    ],
    projects: [],
    unifiedSessions: [
      {
        key: 'ext:e1',
        kind: 'external' as const,
        id: 'e1',
        hostId: 'h1',
        harness: 'codex' as const,
        title: 'Icon-First Thread',
        subtitle: 'CC-AGENT',
        projectId: null,
        projectLabel: 'CC-AGENT',
        status: 'running' as const,
        activeWriting: true,
        pinned: false,
        pinOrder: 0,
        unread: false,
        lifecycleState: 'active' as const,
        snoozedUntil: null,
        updatedAt: now,
        originKind: 'external_local' as const,
      },
    ],
    pendingApprovalCount: 2,
    selectedHostId: 'h1',
    selection: { kind: 'external' as const, id: 'e1' },
    onSelectHost: vi.fn(),
    onSelectSession: vi.fn(),
    onTogglePin: vi.fn(),
    onToggleSettle: vi.fn(),
    onOpenNewTask: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenJumpPalette: vi.fn(),
    onOpenSecondaryView: vi.fn(),
    onProbeOrReconnect: vi.fn(),
    onToggleTheme: vi.fn(),
    onSelectThemePreset: vi.fn(),
    onLogout: vi.fn(),
  };
}

function expectVectorDock(dock: Element) {
  const buttons = Array.from(dock.querySelectorAll('button'));
  expect(buttons.map((button) => button.querySelector('.cc-dock-micro-label')?.textContent))
    .toEqual(['工作流', '自动化', '额度', '风格', '设置']);
  for (const button of buttons) {
    expect(button.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(1);
    expect(button.getAttribute('aria-label')).toBeTruthy();
  }
}

describe('Unified Desktop Web x Mobile Icon-First Architecture', () => {
  const origInnerWidth = window.innerWidth;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    window.matchMedia = origMatchMedia;
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('renders Desktop Icon-First rail (inline host chip, scoped engine selector, 1-row icon footer) and 52px vertical mini-rail when collapsed', () => {
    mockViewport(1440, false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Expanded desktop sidebar
    act(() => {
      root.render(
        <AppShell {...makeBaseShellProps()} sidebarCollapsed={false}>
          <div>workspace</div>
        </AppShell>,
      );
    });

    expect(container.querySelector('.v5-host-chip')).toBeTruthy();
    // Desktop harness/host filter rows are collapsed by default to maximize list height; funnel reveals them
    const filterToggle = container.querySelector<HTMLButtonElement>('.cc-sidebar-filter-toggle');
    expect(filterToggle).toBeTruthy();
    act(() => {
      filterToggle!.click();
    });
    expect(container.querySelector('.cc-sidebar-filter-fields select')).toBeTruthy();
    expectVectorDock(container.querySelector('.v5-desktop-rail-footer')!);
    expect(container.querySelector('.v5-mobile-icon-dock')).toBeNull();
    // Thread row uses vector HarnessBadge instead of verbose CODEX / 本地续聊 text pills
    const row = container.querySelector('.v3-thread-row')!;
    expect(row.querySelector('.v5-harness-badge.h-codex')).toBeTruthy();
    expect(row.textContent).not.toContain('本地续聊');
    expect(row.textContent).not.toContain('CODEX');

    // Collapsed desktop sidebar -> 52px vertical mini-rail with preserved expand button contract
    act(() => {
      root.render(
        <AppShell {...makeBaseShellProps()} sidebarCollapsed={true}>
          <div>workspace</div>
        </AppShell>,
      );
    });

    const miniRail = container.querySelector('.v5-desktop-mini-rail');
    expect(miniRail).toBeTruthy();
    expect(miniRail?.querySelector('button[aria-label="展开左侧会话轨"]')).toBeTruthy();
    expect(miniRail?.querySelector('.v5-mini-rail-badge')?.textContent).toBe('2');

    act(() => root.unmount());
  });

  it('renders Mobile Focus Drawer (48px 5-icon dock, collapsed filter funnel) and compact menu trigger with approval count & host pip', () => {
    mockViewport(390, true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Mobile collapsed state -> single menu trigger with count badge & host pip
    act(() => {
      root.render(
        <AppShell {...makeBaseShellProps()} sidebarCollapsed={true}>
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v5-desktop-mini-rail')).toBeNull();
    const trigger = container.querySelector('.v4-collapsed-rail-bar.is-mobile-trigger');
    expect(trigger).toBeTruthy();
    expect(trigger?.querySelector('button[aria-label="展开左侧会话轨"]')).toBeTruthy();
    expect(trigger?.querySelector('.v5-menu-badge-num')?.textContent).toBe('2');
    expect(trigger?.querySelector('.v5-menu-host-pip.online')).toBeTruthy();

    // Mobile expanded drawer -> filter rows collapsed by default; 5-icon dock visible
    act(() => {
      root.render(
        <AppShell {...makeBaseShellProps()} sidebarCollapsed={false}>
          <div>workspace</div>
        </AppShell>,
      );
    });
    expectVectorDock(container.querySelector('.v5-mobile-icon-dock')!);
    expect(container.querySelectorAll('.v5-mobile-icon-dock > *')).toHaveLength(5);
    expect(container.querySelector('.cc-sidebar-filter-fields select')).toBeNull();

    // Clicking funnel button expands filter rows on demand
    const filterBtn = container.querySelector('.cc-sidebar-filter-toggle') as HTMLButtonElement;
    expect(filterBtn).toBeTruthy();
    act(() => {
      filterBtn.click();
    });
    expect(container.querySelector('.cc-sidebar-filter-fields select')).toBeTruthy();
    expect(container.querySelector('.v5-mobile-filter-fold')).toBeTruthy();

    act(() => root.unmount());
  });

  it('renders pure-icon User & Assistant message actions without text button clutter and toggles revealed class', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <div>
          <UserMessageActions
            blockId="u1"
            text="帮我实施"
            isTaskMode={true}
            isRunning={false}
            checkpoints={[]}
            isRevealed={true}
            onReply={vi.fn()}
            onRewindAndEdit={vi.fn(async () => {})}
          />
          <AssistantMessageActions
            blockId="a1"
            text="已完成优化"
            isLatest={true}
            isTaskMode={true}
            isMobileTouch={true}
            isRevealed={false}
            onReply={vi.fn()}
            onScrollToTop={vi.fn()}
            onForkFromEvent={vi.fn(async () => {})}
          />
        </div>,
      );
    });

    const userAct = container.querySelector('.v3-msg-actions.user.v5-icon-actions');
    expect(userAct?.classList.contains('is-revealed')).toBe(true);
    expect(userAct?.querySelectorAll('.v5-icon-act')).toHaveLength(3);
    expect(userAct?.textContent?.trim()).toBe('');

    const asstAct = container.querySelector('.v3-msg-actions.assistant.v5-icon-actions');
    expect(asstAct?.classList.contains('always-visible')).toBe(true);
    // On mobile latest assistant: Copy + Reply + More (3 compact icon buttons)
    expect(asstAct?.querySelectorAll('.v5-icon-act')).toHaveLength(3);
    expect(asstAct?.textContent?.trim()).toBe('');

    act(() => root.unmount());
  });

  it('enforces V5 unified Icon-First CSS rules while preserving Authoritative Mobile ordering invariant', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const authIdx = css.indexOf('Authoritative Mobile & iPhone Safari Responsive Overrides');
    expect(authIdx).toBeGreaterThan(0);

    // Desktop V5 system sits cleanly before Authoritative Mobile
    expect(css.indexOf('.v5-desktop-mini-rail')).toBeLessThan(authIdx);
    expect(css.indexOf('.v5-harness-icon-grid')).toBeLessThan(authIdx);

    // Mobile V5 focus overrides sit inside/after Authoritative Mobile
    const tail = css.slice(authIdx);
    expect(tail).toContain('.cc-session-bar.v5-mobile-single-bar');
    expect(tail).toContain('.v5-mobile-control-sheet');
    expect(tail).toContain('.v5-mobile-icon-dock');
    expect(tail).toContain('width: 100vw !important;');
    expect(tail).toContain('.v3-msg-actions.v5-icon-actions:not(.always-visible):not(.is-revealed):not(.open)');
  });

  it('keeps exactly 5 direct children in .v5-mobile-icon-dock when optional theme-preset callbacks are omitted', () => {
    mockViewport(390, true);
    const base = makeBaseShellProps();
    const { onSelectThemePreset: omitPresetCallback, ...propsWithoutPreset } = base;
    void omitPresetCallback;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => {
      root.render(
        <AppShell {...propsWithoutPreset} sidebarCollapsed={false}>
          <div>workspace</div>
        </AppShell>,
      );
    });
    const dock = container.querySelector('.v5-mobile-icon-dock')!;
    expect(dock).toBeTruthy();
    expect(dock.children).toHaveLength(5);
    const themeBtn = dock.querySelector<HTMLButtonElement>(
      'button[aria-label="切换视觉主题风格"]',
    );
    expect(themeBtn).toBeTruthy();
    act(() => {
      themeBtn!.click();
    });
    expect(propsWithoutPreset.onToggleTheme).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it('prevents zero-contrast inverted text/icons across all themes including Monochrome Light and Dark', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    // Monochrome active harness chip must invert both count badge and icon via --on-primary
    expect(css).toContain("[data-theme-preset='monochrome'] .v4-harness-chip.active .v4-harness-count");
    expect(css).toContain("[data-theme-preset='monochrome'] .v4-harness-chip.active svg");

    // No V5 block may pair a var(--accent) background with hardcoded #fff foreground (breaks Dark Monochrome where --accent is #fafafa)
    const v5Idx = css.indexOf('V5 Unified Desktop Web × Mobile Icon-First Design System');
    expect(v5Idx).toBeGreaterThan(0);
    const v5Css = css.slice(v5Idx);
    const blocks = [...v5Css.matchAll(/([^{}@]+)\{([^{}]+)\}/g)];
    const badBlocks: string[] = [];
    for (const [, sel, body] of blocks) {
      const hasSolidAccentBg = /background(?:-color)?\s*:[^;]*var\(--(?:accent(?!-soft|-border)|primary(?!-hover))/.test(body);
      const hasHardcodedWhiteFg = /(?:^|;)\s*color\s*:\s*(?:#fff|#ffffff|white)\b/i.test(body);
      if (hasSolidAccentBg && hasHardcodedWhiteFg) {
        badBlocks.push(sel!.trim());
      }
    }
    expect(badBlocks).toEqual([]);
  });
});
