// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  baseCatalogs,
  baseChannels,
  baseHosts,
  baseQuotas,
  fixtureProjects,
  fixtureUser,
  wsConnected,
} from '../../dev/fixtures/settings/settingsFixtureData';
import { SettingsModal } from './SettingsModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Settings Center Batch 3 (Hybrid A+B) Appearance 2-Subtab, Mini-Canvas Theme Cards & PWA Boundaries', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('switches cleanly between Theme/Shortcuts and lazy-mounted PWA sub-tabs while keeping day/night & 3-col mini-canvas radios wired', () => {
    const onToggleTheme = vi.fn();
    const onSelectThemePreset = vi.fn();
    const onOpenShortcutsHelp = vi.fn();

    act(() => {
      root.render(
        <SettingsModal
          open
          tab="appearance"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={fixtureUser}
          hosts={baseHosts}
          quotas={baseQuotas}
          projects={fixtureProjects}
          modelCatalogs={baseCatalogs}
          modelChannels={baseChannels}
          modelsRefreshing={false}
          wsSnapshot={wsConnected}
          theme="dark"
          themePreset="song_zen"
          onProbeWs={vi.fn()}
          onForceReconnectWs={vi.fn()}
          onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
          onRefreshModels={vi.fn().mockResolvedValue(undefined)}
          onUserUpdated={vi.fn()}
          onToggleTheme={onToggleTheme}
          onSelectThemePreset={onSelectThemePreset}
          onOpenShortcutsHelp={onOpenShortcutsHelp}
        />,
      );
    });

    const themeTab = container.querySelector<HTMLButtonElement>('#cc-appearance-tab-theme')!;
    const pwaTab = container.querySelector<HTMLButtonElement>('#cc-appearance-tab-pwa')!;
    expect(themeTab.getAttribute('aria-selected')).toBe('true');
    expect(pwaTab.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('#cc-settings-pwa-panel')).toBeNull();

    // 3 miniature UI canvas theme radio cards + single active badge
    const radios = Array.from(container.querySelectorAll<HTMLButtonElement>('.v6-theme-card[role="radio"]'));
    expect(radios).toHaveLength(3);
    expect(container.querySelectorAll('.cc-set-b3-mini-canvas')).toHaveLength(3);
    expect(radios.filter((r) => r.getAttribute('aria-checked') === 'true')).toHaveLength(1);

    // Selecting classic theme fires callback
    act(() => radios[0]!.click());
    expect(onSelectThemePreset).toHaveBeenCalledWith('classic');

    // Day/night toggle in toolbar switches light mode
    const lightBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-theme-mode-seg button')).find(
      (b) => b.textContent?.includes('浅色'),
    )!;
    act(() => lightBtn.click());
    expect(onToggleTheme).toHaveBeenCalledTimes(1);

    // Full shortcuts modal trigger works
    const shortcutsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('查看完整快捷键表'),
    )!;
    act(() => shortcutsBtn.click());
    expect(onOpenShortcutsHelp).toHaveBeenCalledTimes(1);

    // Switching to PWA sub-tab mounts and reveals flattened AddToHomeScreenGuide
    act(() => pwaTab.click());
    expect(pwaTab.getAttribute('aria-selected')).toBe('true');
    expect(pwaTab.getAttribute('aria-expanded')).toBe('true');
    const pwaPanel = container.querySelector<HTMLElement>('#cc-settings-pwa-panel')!;
    expect(pwaPanel).toBeTruthy();
    expect(pwaPanel.hidden).toBe(false);
    expect(pwaPanel.querySelector('code.cc-inline-code')?.textContent).toBe('CC-AGENT');

    // Switching back to theme sub-tab hides PWA panel cleanly
    act(() => themeTab.click());
    expect(pwaPanel.hidden).toBe(true);
    expect(container.querySelector<HTMLElement>('#cc-appearance-panel-theme')!.hidden).toBe(false);
  });
});
