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
  DHARMA_CURSOR_KEY,
  DHARMA_SOUND_KEY,
  DIAMOND_SUTRA_VERSES,
  DharmaWoodenFishWidget,
} from './DharmaWoodenFishWidget';
import { getDiamondSutraChapter } from './diamondSutraFullText';

function setVisibilityState(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('Dharma Zen Bright Mode Dual Themes (方案 A 敦煌金泥 × 方案 B 宋韵禅院 + 完整三十二分《金刚经》)', () => {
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

  it('renders independent Scheme A (Dunhuang) and Scheme B (Song Zen) Buddha backdrops with 4-corner framing', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Scheme A: Dunhuang Baimiao Buddha + mandala ring + 4 fretwork corners
    act(() => {
      root.render(<DharmaLotusBuddhaBackdrop variant="dunhuang" emphasized />);
    });
    const el = container.querySelector('[data-testid="dharma-buddha-backdrop"]');
    expect(el).toBeTruthy();
    expect(el?.getAttribute('aria-hidden')).toBe('true');
    expect(el?.getAttribute('data-dharma-variant')).toBe('dunhuang');
    expect(el?.classList.contains('is-emphasized')).toBe(true);
    expect(el?.querySelectorAll('.dharma-corner-orn')).toHaveLength(4);
    expect(el?.querySelector('.dharma-buddha-mandala-ring')).toBeTruthy();
    expect(el?.querySelector('img.dharma-buddha-img')?.getAttribute('src')).toBe(
      '/dharma/buddha-lotus.v1.webp',
    );

    // Scheme B: Song Zen Ink Buddha + 4 bamboo-tick corners (no dashed mandala ring)
    act(() => {
      root.render(<DharmaLotusBuddhaBackdrop variant="song_zen" emphasized={false} />);
    });
    expect(el?.getAttribute('data-dharma-variant')).toBe('song_zen');
    expect(el?.classList.contains('is-emphasized')).toBe(false);
    expect(el?.querySelector('.dharma-buddha-mandala-ring')).toBeNull();
    expect(el?.querySelector('img.dharma-buddha-img')?.getAttribute('src')).toBe(
      '/dharma/song-zen-buddha.v1.webp',
    );

    act(() => {
      root.unmount();
    });
  });

  it('chants full 32-chapter Diamond Sutra with persisted progress, interactive Sutra Scroll Popover, chapter jump, A/B switcher, and pause/collapse guards', () => {
    vi.useFakeTimers();
    const onSwitchDharmaVariant = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <DharmaWoodenFishWidget
          variant="dunhuang"
          beatIntervalMs={3200}
          onSwitchDharmaVariant={onSwitchDharmaVariant}
        />,
      );
    });

    const restImg = container.querySelector('img.dharma-muyu-frame.frame-rest');
    const strikeImg = container.querySelector('img.dharma-muyu-frame.frame-strike');
    expect(restImg?.getAttribute('src')).toBe('/dharma/novice-muyu-rest.v1.webp');
    expect(strikeImg?.getAttribute('src')).toBe('/dharma/novice-muyu-strike.v1.webp');

    // Opening clause from Chapter 1 spawns at 60ms and persists cursor
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(strikeImg?.classList.contains('is-visible')).toBe(true);
    let verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses).toHaveLength(1);
    expect(verses[0]?.textContent).toBe(DIAMOND_SUTRA_VERSES[0]);
    expect(verses[0]?.textContent).toContain('如是我闻');
    expect(localStorage.getItem(DHARMA_CURSOR_KEY)).toBe('0');

    // Strike pose settles back after 380ms
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(strikeImg?.classList.contains('is-visible')).toBe(false);

    // Next auto beat spawns clause #2
    act(() => {
      vi.advanceTimersByTime(2850);
    });
    verses = Array.from(container.querySelectorAll('[data-testid="dharma-sutra-verse"] .dharma-sutra-text'));
    expect(verses.map((v) => v.textContent)).toEqual([
      DIAMOND_SUTRA_VERSES[0],
      DIAMOND_SUTRA_VERSES[1],
    ]);

    // Click Cinnabar Chapter Seal to open 「经卷浮笺」 32-chapter Sutra Scroll Popover
    const sealBtn = container.querySelector('[data-testid="dharma-chapter-seal"]') as HTMLButtonElement;
    expect(sealBtn.textContent).toContain('第一分 · 法会因由');
    act(() => {
      sealBtn.click();
    });
    const popover = container.querySelector('[data-testid="dharma-sutra-popover"]');
    expect(popover).toBeTruthy();
    const chButtons = Array.from(popover!.querySelectorAll('.dharma-sp-ch-btn')) as HTMLButtonElement[];
    expect(chButtons).toHaveLength(32);

    // Jump directly to Chapter 32 (应化非真分第三十二)
    act(() => {
      chButtons[31]!.click();
    });
    expect(sealBtn.textContent).toContain('第三十二分 · 应化非真');
    expect(popover!.querySelector('[data-testid="dharma-sutra-passage"]')?.textContent).toBe(
      getDiamondSutraChapter(32).fullText,
    );

    // Switch directly from Scheme A (Dunhuang) to Scheme B (Song Zen) inside popover
    const switchBtn = popover!.querySelector('button[aria-label="切换敦煌金泥与宋韵禅院方案"]') as HTMLButtonElement;
    expect(switchBtn).toBeTruthy();
    act(() => {
      switchBtn.click();
    });
    expect(onSwitchDharmaVariant).toHaveBeenCalledWith('song_zen');

    // Re-render in Scheme B (`song_zen`) and confirm Song Zen dual-frame monk assets swap cleanly
    act(() => {
      root.render(
        <DharmaWoodenFishWidget
          variant="song_zen"
          beatIntervalMs={3200}
          onSwitchDharmaVariant={onSwitchDharmaVariant}
        />,
      );
    });
    expect(container.querySelector('img.dharma-muyu-frame.frame-rest')?.getAttribute('src')).toBe(
      '/dharma/song-zen-monk-rest.v1.webp',
    );
    expect(container.querySelector('img.dharma-muyu-frame.frame-strike')?.getAttribute('src')).toBe(
      '/dharma/song-zen-monk-strike.v1.webp',
    );

    // Manual clicks strictly cap active particles <= 3
    const stageBtn = container.querySelector('.dharma-muyu-stage-btn') as HTMLButtonElement;
    for (let i = 0; i < 4; i++) {
      act(() => {
        vi.advanceTimersByTime(250);
        stageBtn.click();
      });
    }
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBeLessThanOrEqual(3);

    // Background visibility pauses auto-strikes cleanly
    act(() => {
      setVisibilityState('hidden');
      vi.advanceTimersByTime(14_000);
    });
    expect(container.querySelectorAll('[data-testid="dharma-sutra-verse"]').length).toBe(0);

    // Sound toggle & collapse persist cleanly
    const soundBtn = container.querySelector('button[aria-label="开启木鱼梵音"]') as HTMLButtonElement;
    act(() => {
      soundBtn.click();
    });
    expect(localStorage.getItem(DHARMA_SOUND_KEY)).toBe('1');

    const collapseBtn = container.querySelector('button[aria-label="收起木鱼诵经"]') as HTMLButtonElement;
    act(() => {
      collapseBtn.click();
    });
    expect(localStorage.getItem(DHARMA_COLLAPSED_KEY)).toBe('1');
    expect(container.querySelector('[data-testid="dharma-wooden-fish-collapsed"]')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('scopes Dharma CSS strictly to classic & song_zen light modes while isolating Dark & Monochrome', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8');
    expect(css).toContain(":root[data-theme='light']:not([data-theme-preset='monochrome'])");
    expect(css).toContain(":root[data-theme='light'][data-theme-preset='song_zen']");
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

    // Scheme A (classic + light) => Dharma Wheel Seal icon
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="light" themePreset="classic">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v4-brand-mark [data-icon="dharma-wheel-seal"]')).toBeTruthy();

    // Scheme B (song_zen + light) => Dharma Wheel Seal icon + Song Zen subtitle
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="light" themePreset="song_zen">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('.v4-brand-mark [data-icon="dharma-wheel-seal"]')).toBeTruthy();
    expect(container.querySelector('.dharma-brand-subtitle')?.textContent).toContain('宋韵禅院');

    // Dark mode (classic or song_zen) => no Dharma Wheel Seal
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="dark" themePreset="song_zen">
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
