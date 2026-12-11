// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuotaStateItem } from '../../lib/api';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { CodexQuotaInfoButton } from './CodexQuotaInfoPopover';

describe('CodexQuotaInfoButton', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes('fine'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('shows reset card badge on trigger and renders account email, subscription dates, reset cards, credits, and closes on Escape', () => {
    const q: QuotaStateItem = {
      id: 'qst_codex_1',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 8,
      status: 'normal',
      resetAt: '2026-12-18T05:33:26Z',
      source: 'active_rpc',
      detail: {
        planType: 'prolite',
        accountEmail: 'gordon@seasun.example',
        accountType: 'chatgpt',
        workspaceName: 'Seasun AI',
        subscriptionActiveStart: '2026-11-18T00:00:00Z',
        subscriptionActiveUntil: '2026-12-18T00:00:00Z',
        ordinaryUsageAllowed: true,
        accountMetaSampledAt: '2026-12-11T00:00:00Z',
        primaryUsedPercent: 8,
        windowDurationMins: 10080,
        primaryResetAt: '2026-12-18T05:33:26Z',
        credits: { hasCredits: true, unlimited: false, balance: '$24.50' },
        resetCredits: {
          availableCount: 2,
          credits: [
            {
              id: 'rc_1',
              title: 'Weekly Limit Reset Card',
              description: '立即重置当前周配额窗口',
              status: 'available',
              resetType: 'codexRateLimits',
              grantedAt: '2026-12-01T00:00:00Z',
              expiresAt: '2026-12-31T00:00:00Z',
            },
          ],
        },
      },
      updatedAt: '2026-12-11T00:00:00Z',
    };
    const disp = resolveQuotaDisplay(q, Date.parse('2026-12-11T00:00:00Z'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <CodexQuotaInfoButton disp={disp} hostName="DESKTOP-Q6CO5U9" onRefresh={vi.fn(async () => {})} />,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>('.v4-quota-info-btn');
    expect(btn).not.toBeNull();
    expect(btn!.textContent).toContain('重置卡 ×2');

    // Open popover
    act(() => {
      btn!.click();
    });
    const dialog = document.body.querySelector<HTMLElement>('.v4-quota-info-popover');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('gordon@seasun.example');
    expect(dialog!.textContent).toContain('Seasun AI');
    expect(dialog!.textContent).toContain('可用 2 张');
    expect(dialog!.textContent).toContain('Weekly Limit Reset Card');
    expect(dialog!.textContent).toContain('余额 $24.50');

    // Escape closes popover cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeNull();

    act(() => {
      root.unmount();
    });
  });

  it('shows friendly prompt with immediate refresh button when resetCredits has not been polled yet', async () => {
    const onRefresh = vi.fn(async () => {});
    const q: QuotaStateItem = {
      id: 'qst_legacy',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 8,
      status: 'normal',
      resetAt: '2026-12-18T05:33:26Z',
      source: 'local_transcript',
      detail: {
        planType: 'prolite',
        primaryUsedPercent: 8,
        windowDurationMins: 10080,
      },
      updatedAt: '2026-12-11T00:00:00Z',
    };
    const disp = resolveQuotaDisplay(q, Date.parse('2026-12-11T00:00:00Z'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<CodexQuotaInfoButton disp={disp} onRefresh={onRefresh} />);
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!.click();
    });
    const dialog = document.body.querySelector<HTMLElement>('.v4-quota-info-popover');
    expect(dialog?.textContent).toContain('暂未采集');
    expect(dialog?.textContent).toContain('立即采集');

    const refreshBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('立即采集'),
    );
    expect(refreshBtn).toBeTruthy();
    await act(async () => {
      refreshBtn!.click();
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });
});
