// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../layout/AppShell';
import { DharmaLotusBuddhaBackdrop } from './DharmaLotusBuddhaBackdrop';
import {
  DHARMA_COLLAPSED_KEY,
  DHARMA_SOUND_KEY,
  DIAMOND_SUTRA_VERSES,
  DharmaWoodenFishWidget,
} from './DharmaWoodenFishWidget';

function setVisibilityState(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('Dharma Zen Bright Mode (梵境禅光 · 敦煌金泥写经 v2)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    setVisibilityState('visible');
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('renders non-interactive Dunhuang Baimiao Lotus Buddha WebP artwork with emphasized hero mode', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<DharmaLotusBuddhaBackdrop emphasized />);
    });

    const el = container.querySelector('[data-testid="dharma-buddha-backdrop"]');
    expect(el).toBeTruthy();
    expect(el?.getAttribute('aria-hidden')).toBe('true');
    expect(el?.classList.contains('is-emphasized')).toBe(true);
    const img = el?.querySelector('img.dharma-buddha-img') as HTMLImageElement | null;
    expect(img).toBeTruthy();
    expect(img?.getAttribute('src')).toBe('/dharma/buddha-lotus.v1.webp');

    act(() => {
      root.render(<DharmaLotusBuddhaBackdrop emphasized={false} />);
    });
    expect(el?.classList.contains('is-emphasized')).toBe(false);

    act(() => {
      root.unmount();
    });
  });

  it('renders dual-frame Song Gongbi monk, cycles Diamond Sutra verses immediately & automatically, caps DOM nodes <= 3, pauses when hidden, and persists collapse', () => {
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<DharmaWoodenFishWidget beatIntervalMs={3200} />);
    });

    const restImg = container.querySelector('img.dharma-muyu-frame.frame-rest');
    const strikeImg = container.querySelector('img.dharma-muyu-frame.frame-strike');
    expect(restImg?.getAttribute('src')).toBe('/dharma/novice-muyu-rest.v1.webp');
    expect(strikeImg?.getAttribute('src')).toBe('/dharma/novice-muyu-strike.v1.webp');

    // Opening verse spawns almost immediately (60ms) and toggles strike frame
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(strikeImg?.classList.contains('is-visible')).toBe(true);
    let verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses).toHaveLength(1);
    expect(verses[0]?.textContent).toBe(DIAMOND_SUTRA_VERSES[0]);

    // Strike pose returns to poised frame cleanly after 380ms
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(strikeImg?.classList.contains('is-visible')).toBe(false);

    // Next auto beat after remaining beatIntervalMs spawns verse #2
    act(() => {
      vi.advanceTimersByTime(2850);
    });
    verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses.map((v) => v.textContent)).toEqual([
      DIAMOND_SUTRA_VERSES[0],
      DIAMOND_SUTRA_VERSES[1],
    ]);

    // Manual clicks immediately advance verses while strictly capping active particles at <= 3
    const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
    expect(stageBtn).toBeTruthy();
    for (let i = 0; i < 4; i++) {
      act(() => {
        vi.advanceTimersByTime(250);
        stageBtn.click();
      });
    }
    verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses.length).toBeLessThanOrEqual(3);
    expect(verses[verses.length - 1]?.textContent).toBe(DIAMOND_SUTRA_VERSES[5]);

    // Background visibility pauses auto-strikes so verses do not burst while hidden
    const countBeforeHide = verses[verses.length - 1]?.textContent;
    act(() => {
      setVisibilityState('hidden');
      vi.advanceTimersByTime(12_000);
    });
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBe(0);
    act(() => {
      setVisibilityState('visible');
      vi.advanceTimersByTime(3250);
    });
    verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses).toHaveLength(1);
    expect(verses[0]?.textContent).not.toBe(countBeforeHide);

    // Sound toggle defaults to muted, uses SVG icon button, and persists cleanly
    const soundBtn = container.querySelector('button[aria-label="开启木鱼梵音"]') as HTMLButtonElement;
    expect(soundBtn).toBeTruthy();
    expect(soundBtn.getAttribute('aria-pressed')).toBe('false');
    expect(soundBtn.querySelector('svg')).toBeTruthy();
    act(() => {
      soundBtn.click();
    });
    expect(localStorage.getItem(DHARMA_SOUND_KEY)).toBe('1');

    // Collapse to serene pill & persist in localStorage
    const collapseBtn = container.querySelector('button[aria-label="收起木鱼诵经"]') as HTMLButtonElement;
    expect(collapseBtn.querySelector('svg')).toBeTruthy();
    act(() => {
      collapseBtn.click();
    });
    expect(localStorage.getItem(DHARMA_COLLAPSED_KEY)).toBe('1');
    expect(container.querySelector('[data-testid="dharma-wooden-fish-collapsed"]')).toBeTruthy();

    const expandBtn = container.querySelector('button[aria-label="展开木鱼诵经"]') as HTMLButtonElement;
    act(() => {
      expandBtn.click();
    });
    expect(localStorage.getItem(DHARMA_COLLAPSED_KEY)).toBe('0');
    expect(container.querySelector('[data-testid="dharma-wooden-fish-widget"]')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('scopes Dharma Wheel Seal brand mark and Dunhuang CSS strictly to classic light mode', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8');
    expect(css).toContain(":root[data-theme='light']:not([data-theme-preset='monochrome'])");
    expect(css).toContain('.cc-center-pane:has(.cc-composer-input:focus) .dharma-muyu-root');

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const baseProps = {
      user: {
        id: 'u1',
        username: 'gordon',
        displayName: 'Gordon',
        preferences: {
          theme: 'light' as const,
          themePreset: 'classic' as const,
          defaultCloneRootWindows: 'E:/githome',
          defaultCloneRootMac: '~/githome',
          dndEnabled: false,
          dndStart: '23:00',
          dndEnd: '08:00',
        },
        createdAt: new Date().toISOString(),
      },
      wsSnapshot: { connected: true, phase: 'connected' as const, rttMs: 5, attempt: 0, degraded: false },
      hosts: [],
      projects: [],
      unifiedSessions: [],
      pendingApprovalCount: 0,
      selectedHostId: null,
      selection: { kind: 'new' as const, projectId: null },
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
      onLogout: vi.fn(),
    };

    // Classic + light => Dharma Wheel Seal icon
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="light" themePreset="classic">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v4-brand-mark [data-icon="dharma-wheel-seal"]')).toBeTruthy();

    // Classic + dark => no Dharma Wheel Seal
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="dark" themePreset="classic">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v4-brand-mark [data-icon="dharma-wheel-seal"]')).toBeNull();

    // Monochrome + light => Precision brand mark, no Dharma Wheel Seal
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="light" themePreset="monochrome">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v4-brand-mark [data-icon="dharma-wheel-seal"]')).toBeNull();
    expect(container.querySelector('.v4-brand-mark svg rect')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });
});
