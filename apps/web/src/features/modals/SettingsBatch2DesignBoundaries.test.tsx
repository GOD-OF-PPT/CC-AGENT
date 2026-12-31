// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectsApi } from '../../lib/api';
import {
  baseCatalogs,
  baseChannels,
  baseQuotas,
  fixtureProjects,
  fixtureUser,
  fixtureWorktreeInspection,
  stressHosts24,
  wsConnected,
} from '../../dev/fixtures/settings/settingsFixtureData';
import { SettingsModal } from './SettingsModal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Settings Center Batch 2 (Plan B) Hosts 3-Subtab & Master-Detail Boundaries', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockResolvedValue(fixtureWorktreeInspection);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('paginates 24 hosts to 10 in bounded left rail, filters by upgrade status, and switches active inspector cleanly', async () => {
    await act(async () => {
      root.render(
        <SettingsModal
          open
          tab="hosts"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={fixtureUser}
          hosts={stressHosts24}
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
          onToggleTheme={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    // H9: 24 hosts paginate to 10 rail tabs by default
    const railTabs = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-set-b2-rail-item[role="tab"]'));
    expect(railTabs()).toHaveLength(10);
    expect(railTabs()[0]!.getAttribute('aria-selected')).toBe('true');

    // Only 1 inspector panel is visible (not hidden) at a time
    const visibleInspectors = () =>
      Array.from(container.querySelectorAll<HTMLElement>('.cc-set-b2-inspector')).filter(
        (el) => !el.hidden,
      );
    expect(visibleInspectors()).toHaveLength(1);
    expect(visibleInspectors()[0]!.textContent).toContain(stressHosts24[0]!.name);

    // Selecting 2nd rail item switches inspector cleanly
    act(() => railTabs()[1]!.click());
    expect(railTabs()[1]!.getAttribute('aria-selected')).toBe('true');
    expect(visibleInspectors()).toHaveLength(1);
    expect(visibleInspectors()[0]!.textContent).toContain(stressHosts24[1]!.name);

    // Filtering by "待升级" narrows list & shows "重置筛选"
    const upgradePill = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-set-pill-btn')).find(
      (b) => b.textContent?.includes('待升级'),
    )!;
    act(() => upgradePill.click());
    expect(railTabs().length).toBeGreaterThan(0);
    expect(railTabs().length).toBeLessThan(10);
    const resetBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('重置筛选'),
    )!;
    expect(resetBtn).toBeTruthy();

    // Reset filter and expand all 24 hosts via "显示更多"
    act(() => resetBtn.click());
    expect(railTabs()).toHaveLength(10);
    const moreBtn1 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 14 台）'),
    )!;
    act(() => moreBtn1.click());
    expect(railTabs()).toHaveLength(20);
    const moreBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 4 台）'),
    )!;
    act(() => moreBtn2.click());
    expect(railTabs()).toHaveLength(24);
  });

  it('preserves unsaved preference drafts across 3-subtab switches and exposes pending Worktree approval badge', async () => {
    await act(async () => {
      root.render(
        <SettingsModal
          open
          tab="hosts"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={fixtureUser}
          hosts={stressHosts24.slice(0, 3)}
          quotas={baseQuotas}
          projects={fixtureProjects}
          modelCatalogs={baseCatalogs}
          modelChannels={baseChannels}
          modelsRefreshing={false}
          wsSnapshot={wsConnected}
          theme="light"
          themePreset="song_zen"
          onProbeWs={vi.fn()}
          onForceReconnectWs={vi.fn()}
          onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
          onRefreshModels={vi.fn().mockResolvedValue(undefined)}
          onUserUpdated={vi.fn()}
          onToggleTheme={vi.fn()}
        />,
      );
      await Promise.resolve();
    });

    const devicesTab = container.querySelector<HTMLButtonElement>('#cc-hosts-tab-devices')!;
    const prefsTab = container.querySelector<HTMLButtonElement>('#cc-hosts-tab-prefs')!;
    const wtTab = container.querySelector<HTMLButtonElement>('#cc-hosts-tab-worktree')!;

    // Pending Worktree approval highlights "待审" on Sub-tab 3 without hijacking Devices view
    expect(devicesTab.getAttribute('aria-selected')).toBe('true');
    expect(wtTab.textContent).toContain('待审');

    // Switch to Preferences sub-tab & toggle DND
    act(() => prefsTab.click());
    expect(prefsTab.getAttribute('aria-selected')).toBe('true');
    const prefsPanel = container.querySelector<HTMLElement>('#cc-hosts-panel-prefs')!;
    expect(prefsPanel.hidden).toBe(false);

    const dnd = container.querySelector<HTMLInputElement>('#dnd-toggle')!;
    const initialChecked = dnd.checked;
    act(() => dnd.click());
    expect(dnd.checked).toBe(!initialChecked);
    expect(prefsTab.textContent).toContain('未存');

    // Switch to Worktree sub-tab and back -> DND draft is preserved without loss
    act(() => wtTab.click());
    expect(wtTab.getAttribute('aria-selected')).toBe('true');
    const wtPanel = container.querySelector<HTMLElement>('#cc-settings-worktree-panel')!;
    expect(wtPanel.hidden).toBe(false);
    expect(wtPanel.textContent).toContain('批准此脚本哈希');

    act(() => prefsTab.click());
    expect(container.querySelector<HTMLInputElement>('#dnd-toggle')!.checked).toBe(!initialChecked);
  });
});
