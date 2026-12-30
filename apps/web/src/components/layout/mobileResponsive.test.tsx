// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaseBranchPicker } from '../../features/workbench/composer/BaseBranchPicker';
import { ModelPicker } from '../../features/workbench/composer/ModelPicker';
import { projectsApi } from '../../lib/api';
import { AppShell } from './AppShell';

describe('iPhone Safari & mobile responsive layout', () => {
  const origInnerWidth = window.innerWidth;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 390,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    document.body.innerHTML = '';
  });

  it('defaults sidebar drawer collapsed on 390px iPhone viewport, omits inline pixel width, and dismisses via backdrop scrim', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          theme="light"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 42, attempt: 0, degraded: false }}
          hosts={[]}
          projects={[]}
          unifiedSessions={[]}
          pendingApprovalCount={0}
          selectedHostId={null}
          selection={{ kind: 'new', projectId: null }}
          onSelectHost={vi.fn()}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    const sidebar = container.querySelector('aside.v3-sidebar') as HTMLElement;
    expect(sidebar).toBeTruthy();
    expect(sidebar.className).toContain('collapsed');
    expect(sidebar.style.width).toBe('');
    expect(container.querySelector('.v4-mobile-drawer-scrim')).toBeNull();

    // Android/Chromium IME key events must not toggle the drawer through the global Cmd/Ctrl+B shortcut.
    const composingShortcut = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingShortcut, 'isComposing', { value: true });
    act(() => {
      window.dispatchEvent(composingShortcut);
    });
    expect(sidebar.className).toContain('collapsed');

    const ime229Shortcut = new KeyboardEvent('keydown', {
      key: 'b',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(ime229Shortcut, 'keyCode', { value: 229 });
    act(() => {
      window.dispatchEvent(ime229Shortcut);
    });
    expect(sidebar.className).toContain('collapsed');

    // Open mobile drawer via top-left expand button
    const expandBtn = container.querySelector('button[aria-label="展开左侧会话轨"]') as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    act(() => {
      expandBtn.click();
    });

    expect(sidebar.className).not.toContain('collapsed');
    expect(sidebar.style.width).toBe('');
    const scrim = container.querySelector('.v4-mobile-drawer-scrim') as HTMLElement;
    expect(scrim).toBeTruthy();

    // Tapping scrim dismisses the drawer cleanly
    act(() => {
      scrim.click();
    });
    expect(sidebar.className).toContain('collapsed');
    expect(container.querySelector('.v4-mobile-drawer-scrim')).toBeNull();

    act(() => {
      root.unmount();
    });
  });

  it('keeps authoritative mobile drawer, slide-over dock, 100dvh, and 16px iOS zoom-prevention CSS at the end of theme.css', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const mobileIdx = css.lastIndexOf('Authoritative Mobile & iPhone Safari Responsive Overrides');
    const desktopSidebarOverrideIdx = css.indexOf('.v3-sidebar {\n  padding: 6px 10px 6px 12px;');
    const desktopDockOverrideIdx = css.indexOf('.cc-dock {\n  position: relative;');

    expect(mobileIdx).toBeGreaterThan(desktopSidebarOverrideIdx);
    expect(mobileIdx).toBeGreaterThan(desktopDockOverrideIdx);
    const mobileTail = css.slice(mobileIdx);
    expect(mobileTail).toContain('height: 100dvh;');
    expect(mobileTail).toContain('transform: translateX(-105%) !important;');
    expect(mobileTail).toContain('font-size: 16px !important;');
    expect(mobileTail).toContain('flex-direction: column !important;');

    // Verify v4.2 optical scrollbar & hierarchy rules sit ahead of mobile overrides
    const hierarchyIdx = css.indexOf('v4.2 High-Density Visual Hierarchy & Trackless Optical Scrollbar System');
    expect(hierarchyIdx).toBeGreaterThan(-1);
    expect(hierarchyIdx).toBeLessThan(mobileIdx);
    expect(css.slice(hierarchyIdx, mobileIdx)).toContain('::-webkit-scrollbar-button');
    expect(css.slice(hierarchyIdx, mobileIdx)).toContain('scrollbar-gutter: stable;');
    expect(css.slice(hierarchyIdx, mobileIdx)).toContain('.v3-thread-row.selected::before');

    // Verify Scheme A self-hosted Geist + Geist Mono typography and zero legacy SimSun/Songti serif
    expect(css).toContain("font-family: 'Geist'");
    expect(css).toContain("font-family: 'Geist Mono'");
    expect(css).toContain("--font-sans: 'Geist'");
    expect(css).toContain("--font-mono: 'Geist Mono'");
    expect(css).not.toContain('SimSun');
    expect(css).not.toContain('Songti SC');
  });

  it('consolidates ⌘J jump trigger inside sidebar search box and applies running/idle/selected state classes', () => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1440,
    });
    const onOpenJumpPalette = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          theme="light"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 42, attempt: 0, degraded: false }}
          hosts={[]}
          projects={[]}
          unifiedSessions={[
            {
              key: 'ext:e1',
              kind: 'external',
              id: 'e1',
              hostId: 'h1',
              harness: 'codex',
              title: 'Live Running Thread',
              subtitle: 'jx3-brain',
              projectId: null,
              projectLabel: 'jx3-brain',
              status: 'running',
              activeWriting: true,
              pinned: false,
              pinOrder: 0,
              unread: false,
              lifecycleState: 'active',
              snoozedUntil: null,
              updatedAt: new Date().toISOString(),
              originKind: 'external_local',
            },
            {
              key: 'ext:e2',
              kind: 'external',
              id: 'e2',
              hostId: 'h1',
              harness: 'codex',
              title: 'Historical Idle Thread',
              subtitle: 'jx3-brain',
              projectId: null,
              projectLabel: 'jx3-brain',
              status: 'completed',
              activeWriting: false,
              pinned: false,
              pinOrder: 0,
              unread: false,
              lifecycleState: 'active',
              snoozedUntil: null,
              updatedAt: new Date(Date.now() - 3600_000).toISOString(),
              originKind: 'external_local',
            },
          ]}
          pendingApprovalCount={0}
          selectedHostId={null}
          selection={{ kind: 'external', id: 'e1' }}
          onSelectHost={vi.fn()}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={onOpenJumpPalette}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    // Standalone duplicate jump bar is gone; embedded ⌘J button lives inside search box
    expect(container.querySelector('.v4-rail-jump')).toBeNull();
    const jumpKbdBtn = container.querySelector('.v3-search-box .v4-search-jump-kbd') as HTMLButtonElement;
    expect(jumpKbdBtn).toBeTruthy();
    act(() => {
      jumpKbdBtn.click();
    });
    expect(onOpenJumpPalette).toHaveBeenCalledTimes(1);

    const rows = Array.from(container.querySelectorAll('.v3-thread-row'));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.className).toContain('selected');
    expect(rows[0]!.className).toContain('is-running');
    expect(rows[1]!.className).toContain('is-idle');

    act(() => {
      root.unmount();
    });
  });

  it('prevents iOS Safari double-tap hover traps on sidebar thread rows and enters session on first tap', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const dharmaCss = fs.readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8').replace(/\r\n/g, '\n');

    // Hover-reveal of .v3-thread-actions and monochrome row hover must be gated behind fine hover,
    // while monochrome rows reserve the metadata line unconditionally so hover never shifts the list.
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.v3-thread-row:hover \.v3-thread-actions \{/);
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\[data-theme-preset='monochrome'\] \.v3-thread-row:hover \{/);
    expect(css).toMatch(/\[data-theme-preset='monochrome'\] \.v3-thread-row \.v3-thread-sub \{\s*min-block-size: 17px;/);
    expect(css).not.toMatch(/\[data-theme-preset='monochrome'\] \.v3-thread-row\.is-idle:not\(:hover\):not\(\.selected\)\s*\{[^}]*padding/);
    expect(css).toMatch(/@media \(hover: none\), \(pointer: coarse\) \{\s*\.v3-thread-actions:not\(\.open\) \{\s*display: none !important;/);
    expect(dharmaCss).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*:root\[data-theme='light'\]:not\(\[data-theme-preset='monochrome'\]\) \.v3-thread-row:hover:not\(\.selected\)/);

    const onSelectSession = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 42, attempt: 0, degraded: false }}
          hosts={[]}
          projects={[]}
          unifiedSessions={[
            {
              key: 'ext:s1',
              kind: 'external',
              id: 's1',
              hostId: 'h1',
              harness: 'codex',
              title: 'Mobile Single Tap Thread',
              subtitle: 'cc-agent',
              projectId: null,
              projectLabel: 'cc-agent',
              status: 'completed',
              activeWriting: false,
              pinned: false,
              pinOrder: 0,
              unread: false,
              lifecycleState: 'active',
              snoozedUntil: null,
              updatedAt: new Date().toISOString(),
              originKind: 'external_local',
            },
          ]}
          pendingApprovalCount={0}
          selectedHostId={null}
          selection={{ kind: 'new', projectId: null }}
          onSelectHost={vi.fn()}
          onSelectSession={onSelectSession}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    // Expand mobile drawer, tap row once => enters session and auto-closes drawer immediately
    const expandBtn = container.querySelector('button[aria-label="展开左侧会话轨"]') as HTMLButtonElement;
    act(() => {
      expandBtn.click();
    });
    const sidebar = container.querySelector('aside.v3-sidebar') as HTMLElement;
    expect(sidebar.className).not.toContain('collapsed');

    const row = container.querySelector('.v3-thread-row') as HTMLElement;
    expect(row).toBeTruthy();
    act(() => {
      row.click();
    });
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenCalledWith({ kind: 'external', id: 's1' });
    expect(sidebar.className).toContain('collapsed');

    act(() => {
      root.unmount();
    });
  });

  it('portals ModelPicker as a mobile bottom sheet with isolated touch scrolling and single-tap selection', () => {
    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const manyModels = Array.from({ length: 16 }, (_, i) => ({
      id: `gpt-5.${i + 1}-codex`,
      displayName: `GPT-5.${i + 1} Codex`,
      supportedEfforts: ['medium', 'high'],
      defaultEffort: 'high',
      isDefault: i === 0,
    }));

    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="new"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: new Date().toISOString(),
            lastAckSeq: 1,
            metrics: {},
            clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: new Date().toISOString(),
          }}
          modelCatalogs={[
            {
              hostId: 'h1',
              harness: 'codex',
              installed: true,
              models: manyModels,
              defaultModel: manyModels[0]!.id,
              defaultEffort: 'high',
              source: 'live',
              probedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          ]}
          effectiveHarness="codex"
          effectiveModel={manyModels[0]!.id}
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={onSelectModel}
        />,
      );
    });

    // Portaled to document.body (outside container) with backdrop and body scroll-lock class
    expect(container.querySelector('.v3-model-popover')).toBeNull();
    const sheet = document.body.querySelector('.v3-model-popover.is-mobile-sheet') as HTMLElement;
    const backdrop = document.body.querySelector('.v3-model-sheet-backdrop') as HTMLElement;
    const list = sheet.querySelector('.v3-model-list') as HTMLElement;
    const header = sheet.querySelector('.v3-model-sheet-head') as HTMLElement;
    const searchInput = sheet.querySelector('.v3-model-search-input') as HTMLInputElement;
    expect(sheet).toBeTruthy();
    expect(backdrop).toBeTruthy();
    expect(list).toBeTruthy();
    expect(header).toBeTruthy();
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
    // Does not force-focus search input on touch/mobile open
    expect(document.activeElement).not.toBe(searchInput);

    // Simulate scrollable list geometry
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 640 });
    Object.defineProperty(list, 'clientHeight', { configurable: true, value: 240 });
    list.scrollTop = 100;

    const makeTouchEvent = (type: string, x: number, y: number) => {
      const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
      Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] });
      return ev;
    };

    // Scrolling within middle of model list is ALLOWED (defaultPrevented === false)
    list.dispatchEvent(makeTouchEvent('touchstart', 180, 400));
    const innerScroll = makeTouchEvent('touchmove', 180, 360);
    list.dispatchEvent(innerScroll);
    expect(innerScroll.defaultPrevented).toBe(false);

    // Overscrolling past top of model list is BLOCKED so background timeline never scrolls
    list.scrollTop = 0;
    list.dispatchEvent(makeTouchEvent('touchstart', 180, 400));
    const topOverscroll = makeTouchEvent('touchmove', 180, 440);
    list.dispatchEvent(topOverscroll);
    expect(topOverscroll.defaultPrevented).toBe(true);

    // Touch dragging on non-scrollable sheet header is BLOCKED
    header.dispatchEvent(makeTouchEvent('touchstart', 180, 320));
    const headerDrag = makeTouchEvent('touchmove', 180, 360);
    header.dispatchEvent(headerDrag);
    expect(headerDrag.defaultPrevented).toBe(true);

    // Touch dragging on backdrop scrim is BLOCKED
    const backdropDrag = makeTouchEvent('touchmove', 180, 120);
    backdrop.dispatchEvent(backdropDrag);
    expect(backdropDrag.defaultPrevented).toBe(true);

    // Selecting a model row fires onSelectModel and closes sheet
    const rows = Array.from(sheet.querySelectorAll('.v3-model-row')) as HTMLButtonElement[];
    expect(rows.length).toBe(16);
    act(() => {
      rows[3]!.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('codex', 'gpt-5.4-codex', 'high');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    act(() => {
      root.unmount();
    });
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
  });

  it('enforces universal 16px anti-zoom, mobile theme-menu alignment, hidden MessageRail, hover-gated Dharma controls, and BaseBranchPicker mobile bottom sheet', async () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const dharmaCss = fs.readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8').replace(/\r\n/g, '\n');

    // Universal 16px anti-zoom for all inputs, textareas, and native selects on <= 860px
    expect(css).toContain("input:not([type='checkbox']):not([type='radio']):not([type='range']):not([type='file']),");
    expect(css).toContain('textarea,\n  select,');
    // MessageRail hidden on mobile & theme preset popover aligned inside mobile sidebar drawer
    expect(css).toContain('.v3-msg-rail {\n    display: none !important;');
    expect(css).toContain('.v4-rail-theme-picker {\n    position: static !important;');
    // Scrim background scroll locks & landscape bottom-sheet height expansion
    expect(css).toContain('body.v3-mobile-overlay-open .v3-timeline-scroll');
    expect(css).toContain('body.v3-mobile-dock-open .v3-timeline-scroll');
    expect(css).toContain('@media (max-height: 500px)');
    // Hover-gated secondary reveal controls across both stylesheets
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.v3-session-title-wrap:hover \.v3-title-edit-btn \{/);
    expect(dharmaCss).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.dharma-muyu-root:hover \.dharma-muyu-controls \{/);
    expect(dharmaCss).toContain('max-height: calc(100dvh - var(--dharma-composer-h, 108px) - 58px - env(safe-area-inset-top, 0px));');

    // BaseBranchPicker portals as mobile bottom sheet at 390px without stealing focus to search input
    const branchesSpy = vi.spyOn(projectsApi, 'branches').mockResolvedValue({
      source: 'live',
      branches: [
        { name: 'main', isCurrent: true, isRemote: false },
        { name: 'feat/mobile-polish', isCurrent: false, isRemote: false },
      ],
    });
    const onChangeBranch = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<BaseBranchPicker projectId="p1" value="main" onChange={onChangeBranch} />);
      await Promise.resolve();
    });

    const trigger = container.querySelector('.v3-branch-trigger') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    act(() => {
      trigger.click();
    });

    const branchSheet = document.body.querySelector('.v3-branch-popover.is-mobile-sheet') as HTMLElement;
    expect(branchSheet).toBeTruthy();
    expect(container.querySelector('.v3-branch-popover')).toBeNull();
    const branchSearch = branchSheet.querySelector('.v3-model-search-input') as HTMLInputElement;
    expect(document.activeElement).not.toBe(branchSearch);

    const branchRows = Array.from(branchSheet.querySelectorAll('.v3-model-row')) as HTMLButtonElement[];
    expect(branchRows).toHaveLength(2);
    act(() => {
      branchRows[1]!.click();
    });
    expect(onChangeBranch).toHaveBeenCalledWith('feat/mobile-polish');
    expect(document.body.querySelector('.v3-branch-popover.is-mobile-sheet')).toBeNull();

    act(() => {
      root.unmount();
    });
    branchesSpy.mockRestore();
  });

  it('keeps sidebar Restart chip compact on mobile with isolated touch handling and drawer auto-close', async () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    // Restart chip must NOT be stretched to 44px tall inside the 16px sidebar sub-row;
    // instead it renders at 24px visually with an invisible ::after touch hit cushion
    expect(css).toMatch(/@media \(hover: hover\) and \(pointer: fine\) \{\s*\.v3-restart-chip:hover:not\(:disabled\)/);
    expect(css).toMatch(/\.v3-restart-chip \{\s*height: 24px !important;\s*min-height: 24px !important;/);
    expect(css).toMatch(/\.v3-restart-chip::after \{\s*content: '';\s*position: absolute;/);
    expect(css).toContain('.v3-restart-chip:active:not(:disabled)');

    const onSelectSession = vi.fn();
    let resolveRestart: (() => void) | null = null;
    const onRestartThread = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRestart = resolve;
        }),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 42, attempt: 0, degraded: false }}
          hosts={[]}
          projects={[]}
          unifiedSessions={[
            {
              key: 'task:t-failed',
              kind: 'task',
              id: 't-failed',
              hostId: 'h1',
              harness: 'codex',
              title: 'Failed Codex task',
              subtitle: 'cc-agent',
              projectId: null,
              projectLabel: 'cc-agent',
              status: 'failed',
              activeWriting: false,
              pinned: false,
              pinOrder: 0,
              unread: false,
              lifecycleState: 'active',
              snoozedUntil: null,
              updatedAt: new Date().toISOString(),
              originKind: 'managed',
            },
          ]}
          pendingApprovalCount={0}
          selectedHostId={null}
          selection={{ kind: 'new', projectId: null }}
          onSelectHost={vi.fn()}
          onSelectSession={onSelectSession}
          onRestartThread={onRestartThread}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    const expandBtn = container.querySelector('button[aria-label="展开左侧会话轨"]') as HTMLButtonElement;
    act(() => {
      expandBtn.click();
    });
    const sidebar = container.querySelector('aside.v3-sidebar') as HTMLElement;
    expect(sidebar.className).not.toContain('collapsed');

    const restartBtn = container.querySelector('.v3-restart-chip') as HTMLButtonElement;
    expect(restartBtn).toBeTruthy();
    expect(restartBtn.textContent).toBe('重启');

    // Touching Restart must not bubble into parent row long-press or select-row
    act(() => {
      restartBtn.dispatchEvent(new Event('touchstart', { bubbles: true }));
      restartBtn.click();
    });

    expect(onRestartThread).toHaveBeenCalledTimes(1);
    expect(onSelectSession).not.toHaveBeenCalled();
    expect(sidebar.className).toContain('collapsed');
    expect(restartBtn.disabled).toBe(true);
    expect(restartBtn.textContent).toBe('重启中…');

    // Second rapid tap while in flight is ignored
    act(() => {
      restartBtn.click();
    });
    expect(onRestartThread).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveRestart?.();
      await Promise.resolve();
    });
    expect(restartBtn.disabled).toBe(false);
    expect(restartBtn.textContent).toBe('重启');

    act(() => {
      root.unmount();
    });
  });

  it('anchors mobile host status popover to full sidebar brand-row width without horizontal overflow', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    // Host inline wrapper must be position:static so .v4-rail-popover anchors to full-width .v4-brand-row
    expect(css).toMatch(/\.v3-header-popover-wrap\.v5-host-inline-wrap\s*\{[^}]*position:\s*static/);
    // Must NOT have the broken <=640px fixed 286px override that caused massive right-edge overflow/clipping
    expect(css).not.toContain('width: min(286px, calc(100vw - 36px)) !important;');
    expect(css).toContain('.v5-host-row-top');
    expect(css).toContain('.v5-host-popover-quotas .v4-quota-pct');

    const onOpenSettings = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 42, attempt: 0, degraded: false }}
          hosts={[
            {
              id: 'h1',
              name: 'DESKTOP-Q6CO5U9-SUPER-LONG-HOSTNAME',
              os: 'windows',
              arch: 'amd64',
              version: '0.4.3',
              online: true,
              lastSeenAt: new Date().toISOString(),
              lastAckSeq: 123,
              metrics: { memTotalBytes: 32_000_000_000, memUsedBytes: 18_000_000_000, activeSessions: 2 },
              clis: [
                { kind: 'codex', installed: true, version: '0.171.0' },
                { kind: 'claude', installed: true, version: '2.1.0' },
                { kind: 'droid', installed: true, version: '1.0.0' },
                { kind: 'antigravity', installed: true, version: '1.0.0' },
              ],
              cloneRoot: 'E:/githome',
              revokedAt: null,
              createdAt: new Date().toISOString(),
            },
          ]}
          projects={[]}
          unifiedSessions={[]}
          pendingApprovalCount={0}
          selectedHostId="h1"
          selection={{ kind: 'new', projectId: null }}
          onSelectHost={vi.fn()}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={onOpenSettings}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    // Open mobile sidebar drawer then tap the host status chip
    const expandBtn = container.querySelector('button[aria-label="展开左侧会话轨"]') as HTMLButtonElement;
    act(() => {
      expandBtn.click();
    });
    const hostChip = container.querySelector('.v5-host-chip') as HTMLButtonElement;
    expect(hostChip).toBeTruthy();
    act(() => {
      hostChip.click();
    });

    const popover = container.querySelector('.v4-rail-popover[role="dialog"]') as HTMLElement;
    expect(popover).toBeTruthy();
    expect(popover.querySelector('.v5-host-row-top')).toBeTruthy();
    expect(popover.querySelector('.v5-host-row-sub')?.textContent).toContain('codex / claude / droid / antigravity');

    // Clicking settings button closes both host popover and mobile sidebar drawer
    const settingsBtn = popover.querySelector('button[aria-label="管理宿主机"]') as HTMLButtonElement;
    expect(settingsBtn).toBeTruthy();
    act(() => {
      settingsBtn.click();
    });
    expect(onOpenSettings).toHaveBeenCalledWith('hosts');
    expect(container.querySelector('.v4-rail-popover[role="dialog"]')).toBeNull();
    expect(container.querySelector('aside.v3-sidebar')?.className).toContain('collapsed');

    act(() => {
      root.unmount();
    });
  });

  it('prevents systemic mobile popover clipping, z-index inversion, scroll-lock traps, and narrow grid overflows', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const dharmaCss = fs.readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8').replace(/\r\n/g, '\n');
    const newTaskSrc = fs.readFileSync(path.resolve(__dirname, '../../features/tasks/NewTaskModal.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const dockSrc = fs.readFileSync(path.resolve(__dirname, '../../features/workbench/RightInspectorDock.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const qTraySrc = fs.readFileSync(path.resolve(__dirname, '../../features/workbench/composer/DockedQuestionTray.tsx'), 'utf8').replace(/\r\n/g, '\n');

    // Theme preset popover anchors cleanly inside sidebar footer / mobile dock (no off-screen overflow)
    expect(css).toMatch(/\.v4-rail-util-row,\s*\.v4-sidebar-footer-slot,\s*\.v5-mobile-icon-dock\s*\{[^}]*position:\s*relative/);
    expect(css).toMatch(/\.v4-theme-preset-popover\s*\{[^}]*right:\s*0/);

    // Mobile Control-Deck sheet sits below nested ModelPicker / BaseBranchPicker child sheets (119 < 124/125)
    expect(css).toMatch(/\.v5-mobile-control-sheet\s*\{[^}]*z-index:\s*119/);
    expect(css).toMatch(/\.v3-model-sheet-backdrop\.is-child-sheet\s*\{[^}]*z-index:\s*124/);
    expect(css).toMatch(/\.v3-branch-popover\.is-mobile-sheet,\s*\.v3-stash-popover\.is-mobile-sheet\s*\{[^}]*z-index:\s*125 !important/);

    // V5 mobile sheets & dock drill-down extend to coarse-pointer viewports >860px (Pro Max landscape / iPad)
    expect(css).toContain('@media (max-width: 860px), (hover: none), (pointer: coarse)');
    expect(css).toContain('@media (max-width: 920px), (hover: none), (pointer: coarse)');

    // DockedQuestionTray does not double-subtract --kb-inset from --vvh and supports horizontal stepper swipe
    expect(css).not.toContain('calc(var(--vvh, 100dvh) - var(--kb-inset, 0px) - 180px)');
    expect(qTraySrc).toContain("horizontalScrollSelectors: ['.v3-q-stepper']");

    // Fixed portals prevent timeline/composer clipping of rewind popover and context ring tooltip
    expect(css).toContain('.v3-rewind-confirm-pop.is-fixed-portal');
    expect(css).toContain('.v3-ctx-ring-popover.is-fixed-portal');

    // NewTaskModal explicitly whitelists its scrollable source lists and body for touch-scroll guard
    expect(newTaskSrc).toContain("verticalScrollSelectors: ['.cc-nt-source-list', '.v3-new-task-body']");

    // RightInspectorDock switches to detail panel on mobile when requestedPreview opens a file
    expect(dockSrc).toContain("setMobileFileView('detail');");

    // Dharma sutra popover uses fixed mobile sheet on <=860px / short landscape and keeps fallback max-height
    expect(dharmaCss).toContain('@media (max-width: 860px), (max-height: 560px)');
    expect(dharmaCss).toContain('z-index: 30;');

    // Responsive grid & badge wrap helpers exist
    expect(css).toContain('.cc-wf-role-grid');
    expect(css).toContain('.cc-explorer-split');
    expect(css).toContain('.v3-channel-price-inputs');
  });
});
