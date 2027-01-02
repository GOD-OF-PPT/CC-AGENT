// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usageApi } from '../../lib/api';
import {
  emptyUsageAnalytics,
  fixturePricingCatalog,
  stressUsageAnalytics,
  usageFixtureChannels,
  usageFixtureHosts,
  usageFixtureProjects,
} from '../../dev/fixtures/usage/usageFixtureData';
import { UsageAnalyticsPage } from './UsageAnalyticsPage';
import { summarizeUsageDiagnosticText } from './usageDiagnostics';

describe('Usage Batch 2 Design Language v0.5 & Plan B Boundaries', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('sanitizes raw CLI diagnostics & uppercase enums via H13 while folding verbatim payloads into closed <details>', async () => {
    const unit = summarizeUsageDiagnosticText(
      'NEEDS_OPTIMIZATION · command_error:pnpm test allowedFiles cc-ckpt-123',
      '渠道网关诊断',
    );
    expect(unit.headline).not.toContain('command_error:');
    expect(unit.headline).not.toContain('NEEDS_OPTIMIZATION');
    expect(unit.headline).not.toContain('allowedFiles');
    expect(unit.rawDetail).toContain('command_error:pnpm test');

    vi.spyOn(usageApi, 'analytics').mockResolvedValue(stressUsageAnalytics);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <UsageAnalyticsPage
          projects={usageFixtureProjects}
          hosts={usageFixtureHosts}
          modelChannels={usageFixtureChannels}
          onOpenTask={vi.fn()}
        />,
      );
    });

    // Visible channel hints must not leak raw machine tokens outside closed <details>
    const hintEls = Array.from(container.querySelectorAll<HTMLElement>('.cc-usg-hint-text'));
    expect(hintEls.length).toBeGreaterThan(0);
    for (const el of hintEls) {
      expect(el.textContent).not.toMatch(/command_error:|NEEDS_OPTIMIZATION|HEALTHY_NOOP|allowedFiles/);
    }
    const channelDetails = container.querySelectorAll<HTMLDetailsElement>('.cc-usg-diag-details');
    expect(channelDetails.length).toBeGreaterThan(0);
    expect(channelDetails[0]!.open).toBe(false);
    expect(channelDetails[0]!.textContent).toContain('command_error:');

    // Switch to Top Tasks tab and verify title sanitization + closed <details>
    const topTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find((b) =>
      b.textContent?.includes('Top 高消耗'),
    )!;
    act(() => topTab.click());

    const visibleTaskNames = Array.from(container.querySelectorAll<HTMLElement>('.cc-usg-name'));
    expect(visibleTaskNames).toHaveLength(10); // H9 paginated to 10 by default
    for (const el of visibleTaskNames) {
      expect(el.textContent).not.toMatch(/command_error:|NEEDS_OPTIMIZATION|HEALTHY_NOOP|allowedFiles/);
    }

    act(() => root.unmount());
  });

  it('paginates 24-row stress tables to 10 items (H9), expands/collapses cleanly, and enforces unique Primary CTA across pricing toggle', async () => {
    vi.spyOn(usageApi, 'analytics').mockResolvedValue(stressUsageAnalytics);
    vi.spyOn(usageApi, 'pricing').mockResolvedValue(fixturePricingCatalog);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <UsageAnalyticsPage
          projects={usageFixtureProjects}
          hosts={usageFixtureHosts}
          modelChannels={usageFixtureChannels}
          onOpenSubscriptionBoard={vi.fn()}
          onOpenTask={vi.fn()}
        />,
      );
    });

    // 1. Default pagination: 10 visible channel rows out of 24
    expect(container.querySelectorAll('.cc-usage-trow.is-channel-grid')).toHaveLength(10);
    const moreBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 14 项）'),
    )!;
    expect(moreBtn).toBeTruthy();

    act(() => moreBtn.click());
    expect(container.querySelectorAll('.cc-usage-trow.is-channel-grid')).toHaveLength(20);

    const moreBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('显示更多（剩余 4 项）'),
    )!;
    act(() => moreBtn2.click());
    expect(container.querySelectorAll('.cc-usage-trow.is-channel-grid')).toHaveLength(24);

    const collapseBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('收起至前 10 项'),
    )!;
    act(() => collapseBtn.click());
    expect(container.querySelectorAll('.cc-usage-trow.is-channel-grid')).toHaveLength(10);

    // 2. Unique solid Primary CTA invariant: <= 1 at all times
    const primaryBeforePricing = container.querySelectorAll('.cc-usg-btn.is-primary, .cc-btn-primary');
    expect(primaryBeforePricing).toHaveLength(1);
    expect(primaryBeforePricing[0]!.textContent).toContain('刷新');

    const pricingBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('单价配置'),
    )!;
    await act(async () => pricingBtn.click());

    const primaryWithPricing = container.querySelectorAll('.cc-usg-btn.is-primary, .cc-btn-primary');
    expect(primaryWithPricing).toHaveLength(1);
    expect(primaryWithPricing[0]!.textContent).toContain('保存单价');

    // 3. Vertical ArrowDown/ArrowUp + IME 229 guard on Plan B left-rail tablist
    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]'));
    expect(tabs).toHaveLength(5);
    tabs[0]!.focus();

    // IME composition ArrowDown must be ignored
    act(() => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', keyCode: 229, bubbles: true, cancelable: true }),
      );
    });
    expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');

    // Regular ArrowDown advances to tab 1
    act(() => {
      tabs[0]!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
      );
    });
    expect(tabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tabs[1]);

    act(() => root.unmount());
  });

  it('renders 1-click empty-state recovery CTA and complies with Design Language v0.5 CSS invariants (0 !important, 0 #hex, H16 rail, 44px mobile touch floor)', async () => {
    const analyticsSpy = vi.spyOn(usageApi, 'analytics').mockResolvedValue(emptyUsageAnalytics);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <UsageAnalyticsPage
          projects={usageFixtureProjects}
          hosts={usageFixtureHosts}
          onOpenTask={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('当前筛选条件下暂无 Token 消耗趋势数据');
    const reloadBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重新加载',
    )!;
    expect(reloadBtn).toBeTruthy();
    await act(async () => reloadBtn.click());
    expect(analyticsSpy).toHaveBeenCalledTimes(2);

    act(() => root.unmount());

    // Static CSS compliance verification (strip comments before asserting rules)
    const rawCss = readFileSync(resolve(__dirname, './usage-analytics.css'), 'utf8');
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(css).not.toMatch(/!important/);
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toMatch(/container-type:\s*inline-size/);
    expect(css).toMatch(/max-height:\s*min\(640px/);
    expect(css).toMatch(/var\(--hit-touch\)/);
  });
});
