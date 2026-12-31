// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { quotasApi } from '../../lib/api';
import {
  baseGroups,
  fixtureProjects,
  fixtureUser,
  stressCatalogs,
  stressChannels,
  stressHosts,
  stressQuotas,
  wsConnected,
} from '../../dev/fixtures/settings/settingsFixtureData';
import { SettingsModal } from './SettingsModal';
import { formatCompactEndpoint, summarizeSettingsDiagnostic } from './settingsDiagnostics';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Settings Center Batch 1 (Plan A) Design Language v0.5 Density, Folding & Pagination', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(quotasApi, 'get').mockResolvedValue({
      items: stressQuotas,
      groups: baseGroups,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('translates raw CLI/infra diagnostic tokens into calm <=45-char headlines while preserving raw payloads', () => {
    const cliDiag = summarizeSettingsDiagnostic(
      'command_error:pnpm test failed with INFRA_ERROR allowedFiles cc-ckpt-4054179854',
    );
    expect(cliDiag.headline.length).toBeLessThanOrEqual(45);
    expect(cliDiag.headline).not.toMatch(/command_error:|INFRA_ERROR|allowedFiles|cc-ckpt-/);
    expect(cliDiag.hasRawPayload).toBe(true);
    expect(cliDiag.raw).toContain('command_error:pnpm test');

    const shortUrl = formatCompactEndpoint(
      'https://gateway-asia-northeast-prod-cluster-01.internal.corp.example.com/v1/compat/router',
    );
    expect(shortUrl.length).toBeLessThanOrEqual(34);
  });

  it('paginates 24 channels to 10 by default, filters by status pill, and folds raw probe errors inside <details>', () => {
    act(() => {
      root.render(
        <SettingsModal
          open
          tab="models"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={fixtureUser}
          hosts={stressHosts}
          quotas={stressQuotas}
          projects={fixtureProjects}
          modelCatalogs={stressCatalogs}
          modelChannels={stressChannels}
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
    });

    // H9: 24 channels paginate to 10 by default
    expect(container.querySelectorAll('.v3-channel-card')).toHaveLength(10);
    const moreBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 14 条）'),
    ) as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();

    // H13: Raw command_error is folded inside closed <details>, never exposed in collapsed headline
    const firstCard = container.querySelector('.v3-channel-card')!;
    const headline = firstCard.querySelector('.cc-set-diag-headline')!;
    expect(headline.textContent).not.toContain('command_error:');
    const details = firstCard.querySelector('details[data-visual-diagnostic="1"]')!;
    expect(details.hasAttribute('open')).toBe(false);
    expect(details.querySelector('.v3-channel-probe-error')?.textContent).toContain('command_error:');

    // H1/H2: Clicking "Droid 双池" filters list and switches count to "重置筛选"
    const droidPill = Array.from(container.querySelectorAll('.cc-set-pill-btn')).find((b) =>
      b.textContent?.includes('Droid 双池'),
    ) as HTMLButtonElement;
    act(() => droidPill.click());
    expect(container.querySelectorAll('.v3-channel-card').length).toBeLessThan(10);
    const resetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重置筛选'),
    ) as HTMLButtonElement;
    expect(resetBtn).toBeTruthy();

    // Clicking "重置筛选" restores full paginated 10-item view
    act(() => resetBtn.click());
    expect(container.querySelectorAll('.v3-channel-card')).toHaveLength(10);

    // Expanding pagination loads next 10 items, and again reveals all 24 items (preserving every row's copy action)
    const moreBtnAfterReset = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 14 条）'),
    ) as HTMLButtonElement;
    expect(moreBtnAfterReset).toBeTruthy();
    act(() => moreBtnAfterReset.click());
    expect(container.querySelectorAll('.v3-channel-card')).toHaveLength(20);

    const moreBtnFinal = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 4 条）'),
    ) as HTMLButtonElement;
    expect(moreBtnFinal).toBeTruthy();
    act(() => moreBtnFinal.click());
    expect(container.querySelectorAll('.v3-channel-card')).toHaveLength(24);
    expect(
      container.querySelectorAll('button[aria-label^="复制 "][aria-label$=" Base URL"]'),
    ).toHaveLength(24);
  });

  it('paginates 22 host catalogs to 10 with 3-model summary preview and collapsible host quota sections', async () => {
    await act(async () => {
      root.render(
        <SettingsModal
          open
          tab="quotas"
          onTabChange={vi.fn()}
          onClose={vi.fn()}
          user={fixtureUser}
          hosts={stressHosts}
          quotas={stressQuotas}
          projects={fixtureProjects}
          modelCatalogs={stressCatalogs}
          modelChannels={stressChannels}
          modelsRefreshing={false}
          wsSnapshot={wsConnected}
          theme="light"
          themePreset="monochrome"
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

    // Mobile/desktop warning indicator uses aria-hidden dot (no font-size:0 contrast hack)
    const warnDot = container.querySelector('.cc-set-nav-warn-dot');
    expect(warnDot?.getAttribute('aria-hidden')).toBe('true');

    // Host quota section toggle collapses/expands cleanly
    const firstHostToggle = container.querySelector<HTMLButtonElement>('.cc-set-host-toggle')!;
    expect(firstHostToggle.getAttribute('aria-expanded')).toBe('true');
    act(() => firstHostToggle.click());
    expect(firstHostToggle.getAttribute('aria-expanded')).toBe('false');

    // Switch to Host Catalogs sub-tab -> 22 catalogs paginate to 10 & fold INFRA_ERROR
    const catTab = container.querySelector<HTMLButtonElement>('#cc-models-tab-catalogs')!;
    act(() => catTab.click());
    expect(container.querySelectorAll('.cc-catalog-row')).toHaveLength(10);
    const firstPreview = container.querySelector('.cc-set-catalog-preview')!;
    expect(firstPreview.textContent).not.toContain('INFRA_ERROR');
  });
});
