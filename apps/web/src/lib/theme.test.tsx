// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../components/layout/AppShell';
import { SettingsModal } from '../features/modals/SettingsModal';
import {
  DEFAULT_THEME_MODE,
  DEFAULT_THEME_PRESET,
  getDharmaVariant,
  getNextThemePreset,
  getThemeColorMeta,
  getThemePresetDefinition,
  isDharmaLightTheme,
  normalizeThemePreset,
  THEME_PRESETS,
} from './theme';

describe('themePreset system (Scheme A Dunhuang + Scheme B Song Zen + Monochrome Precision)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('normalizes all 3 independent presets, defaults to Song Zen (light + song_zen), cycles cleanly, and returns accurate PWA theme-color metadata', () => {
    expect(DEFAULT_THEME_MODE).toBe('light');
    expect(DEFAULT_THEME_PRESET).toBe('song_zen');
    expect(THEME_PRESETS.map((p) => p.id)).toEqual(['classic', 'song_zen', 'monochrome']);
    expect(normalizeThemePreset('monochrome')).toBe('monochrome');
    expect(normalizeThemePreset('song_zen')).toBe('song_zen');
    expect(normalizeThemePreset('classic')).toBe('classic');
    expect(normalizeThemePreset('unknown')).toBe('song_zen');
    expect(normalizeThemePreset(null)).toBe('song_zen');

    const indexHtml = fs.readFileSync(path.resolve(__dirname, '../../index.html'), 'utf8').replace(/\r\n/g, '\n');
    expect(indexHtml).toContain("var t = savedTheme === 'dark' ? 'dark' : 'light';");
    expect(indexHtml).toContain(": 'song_zen';");
    expect(indexHtml).toContain('<meta name="theme-color" content="#faf9f5" />');

    expect(getNextThemePreset('classic')).toBe('song_zen');
    expect(getNextThemePreset('song_zen')).toBe('monochrome');
    expect(getNextThemePreset('monochrome')).toBe('classic');

    expect(isDharmaLightTheme('light', 'classic')).toBe(true);
    expect(isDharmaLightTheme('light', 'song_zen')).toBe(true);
    expect(isDharmaLightTheme('light', 'monochrome')).toBe(false);
    expect(isDharmaLightTheme('dark', 'classic')).toBe(false);
    expect(isDharmaLightTheme('dark', 'song_zen')).toBe(false);

    expect(getDharmaVariant('classic')).toBe('dunhuang');
    expect(getDharmaVariant('song_zen')).toBe('song_zen');

    expect(getThemePresetDefinition('classic').name).toBe('敦煌金泥');
    expect(getThemePresetDefinition('song_zen').name).toBe('宋韵禅院');
    expect(getThemePresetDefinition('monochrome').name).toBe('精密单色');

    expect(getThemeColorMeta('light', 'monochrome')).toBe('#ffffff');
    expect(getThemeColorMeta('dark', 'monochrome')).toBe('#111111');
    expect(getThemeColorMeta('light', 'classic')).toBe('#fcf9f2');
    expect(getThemeColorMeta('light', 'song_zen')).toBe('#faf9f5');
    expect(getThemeColorMeta('dark', 'classic')).toBe('#111318');
    expect(getThemeColorMeta('dark', 'song_zen')).toBe('#111318');
  });

  it('isolates Monochrome Precision CSS before Authoritative Mobile Overrides while keeping classic intact', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const guofengIdx = css.indexOf('/* ---------- E. Guofeng');
    const monoIdx = css.indexOf("F. v6 Monochrome Precision Studio Theme Preset ([data-theme-preset='monochrome'])");
    const mobileIdx = css.lastIndexOf('Authoritative Mobile & iPhone Safari Responsive Overrides');

    expect(guofengIdx).toBeGreaterThan(-1);
    expect(monoIdx).toBeGreaterThan(guofengIdx);
    expect(mobileIdx).toBeGreaterThan(monoIdx);

    const monoSection = css.slice(monoIdx, mobileIdx);
    expect(monoSection).toContain("[data-theme-preset='monochrome'][data-theme='light']");
    expect(monoSection).toContain('--bg: #ffffff;');
    expect(monoSection).toContain('--bg: #111111;');
    expect(monoSection).toContain('--primary: #0a0a0a;');
    expect(monoSection).toContain('--primary: #fafafa;');
    expect(monoSection).toContain('background-image: none;');

    // Guard against short user bubble action wrapping/overlap & enforce modal close icon styling
    expect(css).toMatch(/\.v3-msg-user-foot\s*\{[^}]*width:\s*max-content;/s);
    expect(css).toMatch(/\.v3-msg-user-foot\s+\.v3-msg-actions\s*\{[^}]*flex-wrap:\s*nowrap;/s);
    expect(css).toContain('.v3-modal-close-btn');
  });

  it('renders all 3 visual theme preset cards in SettingsModal and switches between Scheme A, Scheme B, and Monochrome', () => {
    const onSelectThemePreset = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <SettingsModal
          open
          tab="appearance"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              themePreset: 'classic',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          hosts={[]}
          modelCatalogs={[]}
          modelsRefreshing={false}
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 12, attempt: 0, degraded: false }}
          theme="light"
          themePreset="classic"
          onProbeWs={vi.fn()}
          onForceReconnectWs={vi.fn()}
          onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
          onRefreshModels={vi.fn().mockResolvedValue(undefined)}
          onUserUpdated={vi.fn()}
          onToggleTheme={vi.fn()}
          onSelectThemePreset={onSelectThemePreset}
        />,
      );
    });

    const closeBtn = container.querySelector('.v3-modal-head .v3-modal-close-btn') as HTMLButtonElement | null;
    expect(closeBtn).toBeTruthy();
    expect(closeBtn?.getAttribute('aria-label')).toBe('关闭');
    expect(closeBtn?.querySelector('svg')).toBeTruthy();
    expect(closeBtn?.textContent?.trim()).toBe('');

    const cards = Array.from(container.querySelectorAll('.v6-theme-card')) as HTMLButtonElement[];
    expect(cards).toHaveLength(3);
    expect(cards[0]!.getAttribute('aria-checked')).toBe('true');
    expect(cards[0]!.textContent).toContain('敦煌金泥');
    expect(cards[1]!.textContent).toContain('宋韵禅院');
    expect(cards[2]!.textContent).toContain('精密单色');

    act(() => {
      cards[1]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('song_zen');

    act(() => {
      cards[2]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('monochrome');

    act(() => {
      root.unmount();
    });
  });

  it('unifies visual style switching into the sidebar footer bottom icon popover', () => {
    const onToggleThemePreset = vi.fn();
    const onSelectThemePreset = vi.fn();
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
      onToggleThemePreset,
      onSelectThemePreset,
      wsSnapshot: { connected: true, phase: 'connected' as const, rttMs: 4, attempt: 0, degraded: false },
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

    // No duplicate inline switcher bar; unified bottom icon opens 3-style popover
    act(() => {
      root.render(
        <AppShell {...baseProps} theme="light" themePreset="classic">
          <div>workspace</div>
        </AppShell>,
      );
    });
    expect(container.querySelector('[data-testid="dharma-scheme-switcher"]')).toBeNull();
    const presetBtn = container.querySelector('button[aria-label="切换视觉主题风格"]') as HTMLButtonElement;
    expect(presetBtn).toBeTruthy();
    expect(presetBtn.getAttribute('data-tip') || presetBtn.title).toContain('敦煌金泥');
    act(() => {
      presetBtn.click();
    });
    const popover = container.querySelector('[data-testid="theme-preset-popover"]');
    expect(popover).toBeTruthy();
    const options = Array.from(popover!.querySelectorAll('[role="menuitemradio"]')) as HTMLButtonElement[];
    expect(options).toHaveLength(3);
    expect(options[0]?.textContent).toContain('敦煌金泥');
    expect(options[1]?.textContent).toContain('宋韵禅院');
    expect(options[2]?.textContent).toContain('精密单色');
    act(() => {
      options[1]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('song_zen');
    expect(container.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();

    // In Monochrome (without onSelectThemePreset), falls back cleanly to onToggleThemePreset and shows Precision mark
    act(() => {
      root.render(
        <AppShell
          {...baseProps}
          onSelectThemePreset={undefined}
          theme="light"
          themePreset="monochrome"
        >
          <div>workspace</div>
        </AppShell>,
      );
    });
    const fallbackBtn = container.querySelector('button[aria-label="切换视觉主题风格"]') as HTMLButtonElement;
    expect(fallbackBtn.getAttribute('data-tip') || fallbackBtn.title).toContain('精密单色');
    act(() => {
      fallbackBtn.click();
    });
    expect(onToggleThemePreset).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.v4-brand-mark[data-brand-emblem="ru-kiln-lotus-seal"] img[src="/icons/icon-192.v2.png"]')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('prevents right-edge dead scrollbar-gutter on .v3-modal-card and isolates Firefox scrollbar-width fallback for Chromium 121+', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');

    // 1. .v3-modal-card (overflow: hidden outer shell) explicitly opts out of reserved gutter and never sets scrollbar-gutter: stable
    expect(css).toMatch(/\.v3-modal-card\s*\{[^}]*scrollbar-gutter:\s*auto;/s);
    const stableGutterRules = Array.from(css.matchAll(/([^{}]+)\{[^}]*scrollbar-gutter:\s*stable\b[^}]*\}/gs));
    expect(stableGutterRules.length).toBeGreaterThan(0);
    for (const match of stableGutterRules) {
      const selectorList = match[1] ?? '';
      expect(selectorList).not.toContain('.v3-modal-card');
      expect(selectorList).not.toContain('.v3-secondary-modal-body');
      expect(selectorList).not.toContain('.v3-settings-content');
    }

    // 2. Actual modal scroll bodies receive Tier 1 optical ::-webkit-scrollbar rules
    const scrollbarStart = css.indexOf('/* ---------- A. Trackless Optical Scrollbar System ---------- */');
    const tier0Start = css.indexOf('/* Tier 0 — Zero-Chrome Horizontal Chip & Tab Rails');
    expect(scrollbarStart).toBeGreaterThan(-1);
    expect(tier0Start).toBeGreaterThan(scrollbarStart);
    const scrollbarSection = css.slice(scrollbarStart, tier0Start);

    expect(scrollbarSection).toContain('.v3-secondary-modal-body::-webkit-scrollbar');
    expect(scrollbarSection).toContain('.v3-settings-content::-webkit-scrollbar');
    expect(scrollbarSection).toContain('.v3-secondary-modal-body::-webkit-scrollbar-thumb');
    expect(scrollbarSection).toContain('.v3-settings-content::-webkit-scrollbar-thumb');
    expect(scrollbarSection).toContain('*::-webkit-scrollbar-button');

    // 3. scrollbar-width: thin and scrollbar-color are guarded inside @supports not selector(::-webkit-scrollbar)
    const supportsGuardIdx = scrollbarSection.indexOf('@supports not selector(::-webkit-scrollbar)');
    expect(supportsGuardIdx).toBeGreaterThan(-1);
    const beforeGuard = scrollbarSection.slice(0, supportsGuardIdx);
    const insideGuard = scrollbarSection.slice(supportsGuardIdx);
    expect(beforeGuard).not.toContain('scrollbar-width: thin');
    expect(beforeGuard).not.toContain('scrollbar-color:');
    expect(insideGuard).toContain('scrollbar-width: thin;');
    expect(insideGuard).toContain('scrollbar-color:');
  });
});
