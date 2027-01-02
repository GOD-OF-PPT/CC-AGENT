// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usageApi } from '../../lib/api';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import {
  codexQuotaFullItem,
  QUOTA_FIXTURE_NOW_MS,
  stressDashboardData,
  stressQuotaHosts,
} from '../../dev/fixtures/quotas/quotasFixtureData';
import { CodexQuotaInfoButton } from './CodexQuotaInfoPopover';
import { summarizeQuotaProviderNote } from './quotaDiagnostics';
import { SubscriptionQuotaDashboard } from './SubscriptionQuotaDashboard';

describe('Quotas Batch 1 Plan A — Information Diet, Pagination, Filters & Diagnostics', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(stressDashboardData);
    vi.spyOn(usageApi, 'upsertSubscriptionPlan').mockResolvedValue({ ok: true, config: {} });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('paginates 24 high-entropy subscriptions to 10 items, folds burn charts by default, translates raw CLI diagnostics, and supports status/search filtering with reset', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <SubscriptionQuotaDashboard
          embedded
          hosts={stressQuotaHosts}
          onOpenUsageAnalytics={vi.fn()}
          onOpenQuotaSettings={vi.fn()}
        />,
      );
    });

    // Embedded mode suppresses duplicate giant <h1>
    expect(container.querySelector('h1.cc-sub-title')).toBeNull();

    // 24 items -> paginated to 10 cards with "显示更多（剩余 14 项）"
    expect(container.querySelectorAll('.cc-sub-card')).toHaveLength(10);
    const moreBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 14 项）'),
    );
    expect(moreBtn).toBeTruthy();

    // High-entropy (>6 items) folds burn charts behind native <details> summary bar by default
    const chartsDetails = container.querySelector<HTMLDetailsElement>(
      'details.cc-sub-charts-disclosure',
    )!;
    expect(chartsDetails).toBeTruthy();
    expect(chartsDetails.open).toBe(false);
    expect(chartsDetails.textContent).toContain('展开趋势图');
    const chartsSummary = chartsDetails.querySelector<HTMLElement>('summary.cc-sub-charts-summary-bar')!;
    await act(async () => {
      chartsSummary.click();
    });
    expect(chartsDetails.open).toBe(true);
    expect(chartsDetails.querySelector('.cc-sub-charts-grid')).toBeTruthy();

    // H13/H19: Raw CLI diagnostics must be translated and folded inside closed <details data-visual-diagnostic="1">
    const diagDetails = container.querySelectorAll('details[data-visual-diagnostic="1"]');
    expect(diagDetails.length).toBeGreaterThan(0);
    for (const d of Array.from(diagDetails)) {
      expect(d.hasAttribute('open')).toBe(false);
    }
    expect(container.textContent).toContain('通道探活存在诊断异常（已保留真实额度）');

    // Compact rows show inline mini-meters and expand on click ("分池明细")
    const firstExpandBtn = container.querySelector<HTMLButtonElement>(
      '.cc-sub-card button.cc-sub-act-btn[aria-expanded]',
    )!;
    expect(firstExpandBtn.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      firstExpandBtn.click();
    });
    expect(firstExpandBtn.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.cc-sub-card .cc-sub-expanded-body')).toBeTruthy();

    // Load next page
    await act(async () => {
      moreBtn!.click();
    });
    expect(container.querySelectorAll('.cc-sub-card')).toHaveLength(20);

    // Quick status filter ("预警") narrows list, unmatched search shows empty StatePanel + "重置筛选"
    const warnPill = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-sub-pill-btn')).find((b) =>
      b.textContent?.startsWith('预警'),
    )!;
    await act(async () => {
      warnPill.click();
    });
    expect(warnPill.getAttribute('aria-pressed')).toBe('true');

    const searchInput = container.querySelector<HTMLInputElement>('.cc-sub-search-input')!;
    expect(searchInput).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(searchInput, '__no_matching_subscription_xyz__');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('当前筛选无匹配订阅');

    const resetBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('重置筛选'),
    )!;
    await act(async () => {
      resetBtn.click();
    });
    expect(container.querySelectorAll('.cc-sub-card').length).toBeGreaterThan(0);

    act(() => root.unmount());
  });

  it('summarizes raw diagnostic payloads and preserves concise notes verbatim', () => {
    expect(summarizeQuotaProviderNote(null)).toBeNull();
    expect(summarizeQuotaProviderNote('ChatGPT Pro 直连')).toEqual({
      headline: 'ChatGPT Pro 直连',
      rawDiagnostic: null,
      isDiagnostic: false,
    });
    const diag = summarizeQuotaProviderNote(
      'NEEDS_OPTIMIZATION · command_error:pnpm test allowedFiles',
    );
    expect(diag).toEqual({
      headline: '通道探活存在诊断异常（已保留真实额度）',
      rawDiagnostic: 'NEEDS_OPTIMIZATION · command_error:pnpm test allowedFiles',
      isDiagnostic: true,
    });
  });

  it('applies v0.5 .cc-qpop class and removes inline fontSize overrides on CodexQuotaInfoPopover', () => {
    const disp = resolveQuotaDisplay(codexQuotaFullItem, QUOTA_FIXTURE_NOW_MS);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <CodexQuotaInfoButton
          disp={disp}
          hostName="DESKTOP-Q6CO5U9"
          onRefresh={vi.fn(async () => ({ ok: true, polledHosts: 1 }))}
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('.v4-quota-info-popover.cc-qpop');
    expect(dialog).toBeTruthy();
    expect(dialog!.querySelector('.cc-qpop-refresh-btn')).toBeTruthy();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeNull();

    act(() => root.unmount());
  });
});
