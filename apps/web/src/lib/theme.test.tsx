// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../components/layout/AppShell';
import { SettingsModal } from '../features/modals/SettingsModal';
import {
  DEFAULT_THEME_PRESET,
  getThemeColorMeta,
  getThemePresetDefinition,
  normalizeThemePreset,
  THEME_PRESETS,
} from './theme';

describe('themePreset system (classic preserved + monochrome precision added)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('normalizes presets safely and returns accurate PWA theme-color metadata', () => {
    expect(DEFAULT_THEME_PRESET).toBe('classic');
    expect(THEME_PRESETS.map((p) => p.id)).toEqual(['classic', 'monochrome']);
    expect(normalizeThemePreset('monochrome')).toBe('monochrome');
    expect(normalizeThemePreset('classic')).toBe('classic');
    expect(normalizeThemePreset('unknown')).toBe('classic');
    expect(normalizeThemePreset(null)).toBe('classic');

    expect(getThemePresetDefinition('classic').name).toBe('宋韵玄漆');
    expect(getThemePresetDefinition('monochrome').name).toBe('精密单色');

    expect(getThemeColorMeta('light', 'monochrome')).toBe('#ffffff');
    expect(getThemeColorMeta('dark', 'monochrome')).toBe('#111111');
    expect(getThemeColorMeta('light', 'classic')).toBe('#faf6ec');
    expect(getThemeColorMeta('dark', 'classic')).toBe('#111318');
  });

  it('isolates Monochrome Precision CSS before Authoritative Mobile Overrides while keeping classic intact', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../styles/theme.css'), 'utf8');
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
  });

  it('renders visual theme preset picker in SettingsModal and switches presets cleanly', () => {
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
              theme: 'dark',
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
          theme="dark"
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

    const cards = Array.from(container.querySelectorAll('.v6-theme-card')) as HTMLButtonElement[];
    expect(cards).toHaveLength(2);
    expect(cards[0]!.getAttribute('aria-checked')).toBe('true');
    expect(cards[1]!.getAttribute('aria-checked')).toBe('false');
    expect(cards[1]!.textContent).toContain('精密单色');

    act(() => {
      cards[1]!.click();
    });
    expect(onSelectThemePreset).toHaveBeenCalledWith('monochrome');

    act(() => {
      root.unmount();
    });
  });

  it('exposes quick theme-preset switcher button in AppShell sidebar footer', () => {
    const onToggleThemePreset = vi.fn();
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
              themePreset: 'monochrome',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: new Date().toISOString(),
          }}
          theme="light"
          themePreset="monochrome"
          onToggleThemePreset={onToggleThemePreset}
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 4, attempt: 0, degraded: false }}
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

    const presetBtn = container.querySelector('button[aria-label="切换视觉主题风格"]') as HTMLButtonElement;
    expect(presetBtn).toBeTruthy();
    expect(presetBtn.title).toContain('精密单色');
    act(() => {
      presetBtn.click();
    });
    expect(onToggleThemePreset).toHaveBeenCalledTimes(1);

    // Brand mark switches to monochrome bracket SVG emblem
    const brandRect = container.querySelector('.v4-brand-mark svg rect');
    expect(brandRect).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });
});
