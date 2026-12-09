// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8');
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
  });
});
