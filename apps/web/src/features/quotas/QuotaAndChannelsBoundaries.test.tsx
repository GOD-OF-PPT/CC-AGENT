// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  modelChannelsApi,
  quotasApi,
  usageApi,
  type HostItem,
  type ModelChannelItem,
  type ModelGroupItem,
  type QuotaStateItem,
  type SubscriptionQuotaCardItem,
  type SubscriptionQuotaDashboardResponse,
  type SubscriptionWindowGauge,
} from '../../lib/api';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { useModalFocus } from '../../lib/useModalFocus';
import { ModelChannelsPanel } from '../channels/ModelChannelsPanel';
import { CodexQuotaInfoButton } from './CodexQuotaInfoPopover';
import { QuotaPage } from './QuotaPage';
import { SubscriptionQuotaDashboard } from './SubscriptionQuotaDashboard';

const NOW_ISO = '2026-12-28T10:00:00.000Z';

function mockViewport(width: number, pointer: 'fine' | 'coarse', height = 844): () => void {
  const origWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const origHeightDesc = Object.getOwnPropertyDescriptor(window, 'innerHeight');
  const origMatchMediaDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'innerHeight', {
    configurable: true,
    writable: true,
    value: height,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const maxWidthMatch = query.match(/max-width:\s*(\d+)px/);
      let matches: boolean;
      if (maxWidthMatch) {
        matches = width <= Number(maxWidthMatch[1]);
      } else if (pointer === 'fine') {
        matches = query.includes('pointer: fine') || query.includes('hover: hover');
      } else {
        matches = query.includes('pointer: coarse') || query.includes('hover: none');
      }
      return {
        matches,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      };
    },
  });

  return () => {
    if (origWidthDesc) Object.defineProperty(window, 'innerWidth', origWidthDesc);
    if (origHeightDesc) Object.defineProperty(window, 'innerHeight', origHeightDesc);
    if (origMatchMediaDesc) Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: { isComposing?: boolean; keyCode?: number; shiftKey?: boolean } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    shiftKey: opts.shiftKey ?? false,
    bubbles: true,
    cancelable: true,
  });
  if (opts.isComposing !== undefined) {
    Object.defineProperty(ev, 'isComposing', { value: opts.isComposing });
  }
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  target.dispatchEvent(ev);
  return ev;
}

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'h_mac',
    name: 'MAC-DEV',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.22',
    capabilities: ['channels.custom', 'channels.bridge', 'channels.probe', 'channels.factory_subscription', 'quota.codex_meta'],
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 12,
    metrics: {},
    clis: [
      { kind: 'codex', installed: true, version: '1.0.0' },
      { kind: 'claude', installed: true, version: '2.0.0' },
      { kind: 'droid', installed: true, version: '0.9.0' },
      { kind: 'antigravity', installed: true, version: '2.0.0' },
    ],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeChannel(overrides: Partial<ModelChannelItem> = {}): ModelChannelItem {
  return {
    id: 'ch_relay',
    slug: 'relay-1',
    name: 'Claude 中转站',
    enabled: true,
    wireProtocol: 'anthropic_messages',
    carrierHarness: 'claude',
    authMode: 'x_api_key',
    baseUrl: 'https://relay.example.com',
    hasApiKey: true,
    apiKeyMasked: 'sk-r••••9999',
    customHeaderKeys: [],
    models: [
      { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', isDefault: true },
    ],
    slotMapping: {},
    budget: {},
    maxOutputTokens: null,
    sortOrder: 0,
    lastProbedAt: NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      budgetUsedPercent: null,
      status: 'normal',
    },
    ...overrides,
  };
}

function makeCodexQuota(overrides: Partial<QuotaStateItem> = {}): QuotaStateItem {
  return {
    id: 'qst_codex_r7',
    hostId: 'h_mac',
    harness: 'codex',
    modelKey: 'codex-account',
    usedPercent: 18,
    status: 'normal',
    resetAt: '2026-12-28T15:00:00.000Z',
    source: 'active_rpc',
    detail: {
      planType: 'prolite',
      accountEmail: 'tester@example.com',
      accountType: 'chatgpt',
      workspaceName: 'Workspace R7',
      ordinaryUsageAllowed: true,
      accountMetaSampledAt: NOW_ISO,
      primaryUsedPercent: 18,
      windowDurationMins: 300,
      primaryResetAt: '2026-12-28T15:00:00.000Z',
      resetCredits: {
        availableCount: 1,
        credits: [
          {
            id: 'rc_r7',
            title: 'Weekly Limit Reset Card',
            description: '立即重置当前周配额',
            status: 'available',
            resetType: 'codexRateLimits',
          },
        ],
      },
    },
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeGauge(partial: Partial<SubscriptionWindowGauge> = {}): SubscriptionWindowGauge {
  return {
    supported: true,
    unsupportedReason: null,
    usedPercent: 25,
    remainingPercent: 75,
    officialUsedPercent: 25,
    estimatedUsedPercent: null,
    hasExplicitBudgetCeiling: false,
    elapsedPercent: 40,
    expectedRemainingPercent: 60,
    paceDeltaPercent: 15,
    paceStage: 'reserve',
    willLastUntilReset: true,
    dailyTargetPercent: 15,
    externalUsageDetected: false,
    partialCoverageDetected: false,
    managedEquivalentCostUsd: partial.metrics?.equivalentCostUsd ?? 10,
    localExternalEquivalentCostUsd: 0,
    source: 'official_telemetry',
    status: 'normal',
    windowStartAt: null,
    resetAt: '2026-12-29T10:00:00.000Z',
    burnRateUsdPerHour: 1,
    burnRateTokensPerMin: 5000,
    pacingRatio: 0.8,
    projectedExhaustionAt: null,
    budgetUsd: null,
    budgetTokens: null,
    impliedBudgetUsd: null,
    planReferenceUsd: null,
    estimatedRemainingUsd: null,
    empiricalLowerBoundUsd: null,
    empiricalWindowCapacityUsd: null,
    estimatedRemainingTurns: null,
    estimatedRemainingDecodeMinutes: null,
    metrics: {
      turns: 8,
      uncachedInputTokens: 100_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 400_000,
      inputTokens: 500_000,
      outputTokens: 50_000,
      reasoningTokens: 0,
      totalTokens: 550_000,
      cacheHitRate: 80,
      equivalentCostUsd: 10,
      actualCostUsd: 0,
    },
    ...partial,
  };
}

const SAMPLE_PLANS = [
  {
    id: 'agy_pro',
    harness: 'antigravity',
    label: 'Google AI Pro ($19.99/月 · 5h + 周)',
    shortLabel: 'AI Pro ($20)',
    monthlyPriceUsd: 20,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 18,
    budgetWeeklyUsd: 120,
    referenceTokens5h: 4_500_000,
    referenceTokensWeekly: 30_000_000,
    highlights: 'AI Pro',
  },
  {
    id: 'custom',
    harness: 'custom',
    label: '自定义 5h / 周额度预算',
    shortLabel: '自定义额度',
    monthlyPriceUsd: null,
    has5hWindow: true,
    hasWeeklyWindow: true,
    budget5hUsd: 50,
    budgetWeeklyUsd: 300,
    referenceTokens5h: null,
    referenceTokensWeekly: null,
    highlights: 'Custom',
  },
];

function makeSubCard(overrides: Partial<SubscriptionQuotaCardItem> = {}): SubscriptionQuotaCardItem {
  return {
    key: 'host:h_mac::native::antigravity',
    scopeKey: 'host:h_mac::antigravity',
    harness: 'antigravity',
    channelId: null,
    hostId: 'h_mac',
    hostName: 'MAC-DEV',
    title: 'Google Antigravity 订阅',
    accountEmail: null,
    providerNote: null,
    planId: 'agy_pro',
    planLabel: 'Google AI Pro ($19.99/月 · 5h + 周)',
    planPriceMonthlyUsd: 20,
    planSource: 'user_configured',
    custom5hCostUsd: null,
    customWeeklyCostUsd: null,
    custom5hTokens: null,
    customWeeklyTokens: null,
    availablePlans: SAMPLE_PLANS,
    telemetrySampledAt: NOW_ISO,
    resetCreditsAvailable: null,
    window5h: makeGauge(),
    windowWeekly: makeGauge({ usedPercent: 30, remainingPercent: 70, officialUsedPercent: 30 }),
    pools: [],
    subPools: [],
    valueTrack: {
      window5hEquivalentUsd: 10,
      window5hManagedUsd: 10,
      window5hLocalExternalUsd: 0,
      window5hTokens: 550_000,
      weeklyEquivalentUsd: 40,
      weeklyManagedUsd: 40,
      weeklyLocalExternalUsd: 0,
      weeklyTokens: 2_000_000,
      weeklyTurns: 20,
      weeklyCacheHitRate: 80,
      projectedMonthlyEquivalentUsd: 160,
      monthlyPlanFeeUsd: 20,
      roiMultiplier: 8,
      plan5hCapacityUsd: 50,
      planWeeklyCapacityUsd: 300,
      planMonthlyCapacityUsd: 1200,
      planWeeklyRemainingUsd: 210,
      planCapacityMultiplier: 60,
      coverageMode: 'managed_only',
    },
    tpsAndLatency: {
      avgDecodeTps: 42.5,
      peakDecodeTps: 60.0,
      avgTtftMs: 1100,
      sampledTurns: 8,
      byModel: [],
    },
    ...overrides,
  };
}

function makeDashboard(
  overrides: Partial<SubscriptionQuotaDashboardResponse> = {},
): SubscriptionQuotaDashboardResponse {
  return {
    generatedAt: NOW_ISO,
    summary: {
      activeSubscriptions: 1,
      constrainedCount: 0,
      fastBurnCount: 0,
      tightest5h: null,
      tightestWeekly: null,
      earliestProjectedExhaustion: null,
      window5hTotalEquivalentUsd: 10,
      window5hTotalTokens: 550_000,
      weeklyTotalEquivalentUsd: 40,
      weeklyTotalTokens: 2_000_000,
      overallAvgDecodeTps: 42.5,
      overallPeakDecodeTps: 60.0,
      overallAvgTtftMs: 1100,
      estimatedMonthlySubscriptionFeeUsd: 20,
      projectedMonthlyEquivalentUsd: 160,
      valueRoiMultiplier: 8,
      totalPlanWeeklyCapacityUsd: 300,
      totalPlanWeeklyRemainingUsd: 210,
    },
    items: [makeSubCard()],
    hourly5hTimeline: Array.from({ length: 12 }, (_, i) => {
      const byHarness: Record<string, number> =
        i === 0 ? { dsh: 600_000, codex: 400_000 } : { antigravity: 1_000_000 };
      return {
        bucket: `2026-12-28T0${Math.floor(i / 4) + 5}:${String((i % 4) * 15).padStart(2, '0')}:00.000Z`,
        label: `0${Math.floor(i / 4) + 5}:${String((i % 4) * 15).padStart(2, '0')}`,
        totalTokens: 1_000_000,
        outputTokens: 50_000,
        equivalentCostUsd: 4.5,
        turns: 2,
        byHarness,
      };
    }),
    daily7dTimeline: Array.from({ length: 7 }, (_, i) => ({
      bucket: `2026-12-${22 + i}`,
      label: `12/${22 + i}`,
      totalTokens: 2_000_000,
      outputTokens: 100_000,
      equivalentCostUsd: 9.0,
      turns: 4,
      byHarness: { antigravity: 2_000_000 },
    })),
    planCatalog: [],
    ...overrides,
  };
}

function ModalShell({
  onClose,
  zIndex = 100,
  children,
}: {
  onClose: () => void;
  zIndex?: number;
  children: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useModalFocus({
    open: true,
    containerRef: cardRef,
    onClose,
    restoreFocus: false,
  });
  return (
    <div
      className="v3-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="模拟设置弹窗"
      style={{ zIndex }}
    >
      <div ref={cardRef} className="v3-modal-card" tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}

let restoreViewport: (() => void) | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  restoreViewport = mockViewport(1440, 'fine', 900);
});

afterEach(() => {
  restoreViewport?.();
  restoreViewport = null;
  document.body.innerHTML = '';
  document.body.className = '';
  document.documentElement.removeAttribute('data-overlay-open');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ModelChannelsPanel Escape Stacking, BackDismiss LIFO, IME 229, Safe % & Error Recovery (ModelChannelsPanel.tsx)', () => {
  it('re-arms pushState sentinel on dirty Back swipe (popstate), opens discard ConfirmModal, keeps form Back-dismissible after cancelling discard, and closes on clean Back swipe', async () => {
    restoreViewport?.();
    restoreViewport = mockViewport(375, 'coarse', 812);
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const onDirtyChange = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelChannelsPanel
          hosts={[makeHost()]}
          channels={[makeChannel()]}
          onChanged={vi.fn()}
          onDirtyChange={onDirtyChange}
        />,
      );
    });

    const addBtn = container.querySelector<HTMLButtonElement>('[data-channel-opener="create"]')!;
    expect(addBtn).toBeTruthy();
    act(() => {
      addBtn.click();
    });
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();
    expect(pushSpy).toHaveBeenCalledTimes(1);

    // Dirty the form by editing channel display name
    const nameInput = container.querySelector<HTMLInputElement>(
      '.v3-channel-form-card input[placeholder*="OpenRouter"]',
    )!;
    expect(nameInput).toBeTruthy();
    act(() => {
      setInputValue(nameInput, '未保存的新渠道');
    });
    expect(container.textContent).toContain('未保存修改');
    expect(onDirtyChange).toHaveBeenLastCalledWith(true);

    // Back swipe #1 while dirty: opens discard ConfirmModal, returns false, re-arms pushState sentinel
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(pushSpy).toHaveBeenCalledTimes(2);
    const discardModal1 = document.body.querySelector('.v3-confirm-modal-backdrop');
    expect(discardModal1).toBeTruthy();
    expect(discardModal1?.textContent).toContain('放弃未保存的渠道修改？');
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();

    // Cancel discard ("继续编辑"): ConfirmModal closes, form remains open & Back-dismissible
    const keepEditingBtn1 = Array.from(
      discardModal1!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('继续编辑'))!;
    expect(keepEditingBtn1).toBeTruthy();
    act(() => {
      keepEditingBtn1.click();
    });
    expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();

    // Back swipe #2 while STILL dirty: 'channel-form' was NOT drained, so discard ConfirmModal opens again!
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(pushSpy).toHaveBeenCalledTimes(3);
    const discardModal2 = document.body.querySelector('.v3-confirm-modal-backdrop');
    expect(discardModal2).toBeTruthy();
    const keepEditingBtn2 = Array.from(
      discardModal2!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('继续编辑'))!;
    act(() => {
      keepEditingBtn2.click();
    });
    expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();

    // Revert input back to clean state, then Back swipe #3 cleanly closes the channel form
    act(() => {
      setInputValue(nameInput, '');
    });
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(container.querySelector('.v3-channel-form-card')).toBeNull();

    act(() => root.unmount());
  });

  it('yields Escape to higher stacked modals (ShortcutsHelpModal, FeedbackModal, ConfirmModal) above SettingsModal, and closes/prompts/restores focus cleanly when topmost', () => {
    const onCloseSettings = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const renderWithHigher = (higher: 'none' | 'shortcuts' | 'feedback' | 'confirm') => {
      act(() => {
        root.render(
          <>
            <ModalShell onClose={onCloseSettings} zIndex={100}>
              <ModelChannelsPanel
                hosts={[makeHost()]}
                channels={[makeChannel()]}
                onChanged={vi.fn()}
              />
            </ModalShell>
            {higher === 'shortcuts' && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="快捷键速查"
                className="v3-modal-backdrop v3-shortcuts-backdrop"
                style={{ zIndex: 130 }}
              >
                <div className="v3-modal-card">ShortcutsHelpModal</div>
              </div>
            )}
            {higher === 'feedback' && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="问题反馈"
                className="v3-modal-backdrop cc-feedback-backdrop"
                style={{ zIndex: 130 }}
              >
                <div className="v3-modal-card">FeedbackModal</div>
              </div>
            )}
            {higher === 'confirm' && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="高危确认"
                className="v3-confirm-modal-backdrop"
                style={{ zIndex: 150 }}
              >
                <div className="v3-confirm-modal-card">ExternalConfirmModal</div>
              </div>
            )}
          </>,
        );
      });
    };

    renderWithHigher('none');
    const createBtn = container.querySelector<HTMLButtonElement>('[data-channel-opener="create"]')!;
    act(() => {
      createBtn.focus();
      createBtn.click();
    });
    const formCard = container.querySelector<HTMLElement>('.v3-channel-form-card');
    expect(formCard).toBeTruthy();
    expect(formCard?.getAttribute('data-escape-trap')).toBe('true');

    // Escape must yield to every higher stacked modal above SettingsModal
    for (const overlay of ['shortcuts', 'feedback', 'confirm'] as const) {
      renderWithHigher(overlay);
      let ev!: KeyboardEvent;
      act(() => {
        ev = dispatchKeyDown(window, 'Escape');
      });
      expect(ev.defaultPrevented).toBe(false);
      expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();
      expect(onCloseSettings).not.toHaveBeenCalled();
    }

    // Back to topmost: IME 229 Escape is ignored
    renderWithHigher('none');
    act(() => {
      dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      dispatchKeyDown(window, 'Escape', { isComposing: true });
    });
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Dirty form + topmost Escape opens discard ConfirmModal without closing form or SettingsModal
    const nameInput = container.querySelector<HTMLInputElement>(
      '.v3-channel-form-card input[placeholder*="OpenRouter"]',
    )!;
    act(() => {
      setInputValue(nameInput, '修改中的渠道');
    });
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    const discardBackdrop = document.body.querySelector<HTMLElement>('.v3-confirm-modal-backdrop');
    expect(discardBackdrop).toBeTruthy();
    // jsdom does not load theme.css where .v3-confirm-modal-backdrop sets z-index: 152.
    discardBackdrop!.style.zIndex = '152';
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Pressing Escape dismisses ONLY the discard ConfirmModal (form stays open)
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Clean form + topmost Escape closes ONLY the channel form and restores focus to opener
    act(() => {
      setInputValue(nameInput, '');
    });
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(container.querySelector('.v3-channel-form-card')).toBeNull();
    expect(onCloseSettings).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(
      container.querySelector<HTMLButtonElement>('[data-channel-opener="create"]'),
    );

    act(() => root.unmount());
  });

  it('guards IME 229 Enter on name/baseUrl, prevents Enter submit on all 3 slotMapping datalist inputs, deduplicates double-click save, and locks Escape while saving', async () => {
    let resolveCreate!: () => void;
    const createSpy = vi.spyOn(modelChannelsApi, 'create').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = () => resolve(makeChannel({ id: 'ch_created' }));
        }),
    );
    const onChanged = vi.fn(async () => {});
    const onCloseSettings = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModalShell onClose={onCloseSettings}>
          <ModelChannelsPanel hosts={[makeHost()]} channels={[]} onChanged={onChanged} />
        </ModalShell>,
      );
    });

    // Open create form via Anthropic preset (carrierHarness=claude, models populated)
    const anthropicCard = container.querySelector<HTMLButtonElement>(
      '[data-channel-opener="preset:anthropic_relay"]',
    )!;
    expect(anthropicCard).toBeTruthy();
    act(() => {
      anthropicCard.click();
    });

    const form = container.querySelector<HTMLFormElement>('.v3-channel-form-card')!;
    const nameInput = form.querySelector<HTMLInputElement>('input[value="Claude 第三方中转"]')!;
    const urlInput = form.querySelector<HTMLInputElement>('input[value="https://api.anthropic.com"]')!;
    expect(nameInput).toBeTruthy();
    expect(urlInput).toBeTruthy();

    // IME 229 & isComposing Enter prevented on name & baseUrl; plain Enter allowed
    for (const input of [nameInput, urlInput]) {
      let ev229!: KeyboardEvent;
      let evComp!: KeyboardEvent;
      let evPlain!: KeyboardEvent;
      act(() => {
        ev229 = dispatchKeyDown(input, 'Enter', { keyCode: 229 });
        evComp = dispatchKeyDown(input, 'Enter', { isComposing: true });
        evPlain = dispatchKeyDown(input, 'Enter');
      });
      expect(ev229.defaultPrevented).toBe(true);
      expect(evComp.defaultPrevented).toBe(true);
      expect(evPlain.defaultPrevented).toBe(false);
    }

    // Expand Claude Code slotMapping section and verify preventFormSubmitOnEnter on all 3 datalist inputs
    const slotCollapseBtn = Array.from(
      form.querySelectorAll<HTMLButtonElement>('.v3-channel-collapse-trigger'),
    ).find((b) => b.textContent?.includes('槽位映射'))!;
    expect(slotCollapseBtn).toBeTruthy();
    act(() => {
      slotCollapseBtn.click();
    });
    const slotInputs = Array.from(
      form.querySelectorAll<HTMLInputElement>('input[list="cc-channel-models-datalist"]'),
    );
    expect(slotInputs).toHaveLength(3);
    for (const slotInput of slotInputs) {
      let evPlain!: KeyboardEvent;
      let evIme!: KeyboardEvent;
      act(() => {
        evPlain = dispatchKeyDown(slotInput, 'Enter');
        evIme = dispatchKeyDown(slotInput, 'Enter', { keyCode: 229 });
      });
      expect(evPlain.defaultPrevented).toBe(true);
      expect(evIme.defaultPrevented).toBe(true);
    }
    expect(createSpy).not.toHaveBeenCalled();

    // Fill API key and trigger rapid double-submit -> must fire only 1 API call
    const keyInput = form.querySelector<HTMLInputElement>('input[type="password"]')!;
    act(() => {
      setInputValue(keyInput, 'sk-ant-test-12345');
    });

    act(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Escape while saving MUST lock (does not close channel form or parent modal, and stops propagation)
    let escDuringSave!: KeyboardEvent;
    act(() => {
      escDuringSave = dispatchKeyDown(window, 'Escape');
    });
    expect(escDuringSave.defaultPrevented).toBe(true);
    expect(container.querySelector('.v3-channel-form-card')).toBeTruthy();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Settle save -> closes form cleanly
    await act(async () => {
      resolveCreate();
      await Promise.resolve();
    });
    expect(container.querySelector('.v3-channel-form-card')).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('localizes failed probe/toggle/save/delete errors via formatUiError, renders only 1 role="alert" when formOpen with onDismiss banners, and displays 99.6% factory pool as 余 1% (never 0%)', async () => {
    const factoryChannel = makeChannel({
      id: 'ch_droid_996',
      slug: 'droid-996',
      name: 'Droid 99.6% 订阅账号',
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      authMode: 'bearer',
      baseUrl: 'https://api.factory.ai',
      usageSummary: {
        period: 'monthly',
        sessions: 2,
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        estimatedCostUsd: 0,
        budgetUsedPercent: null,
        status: 'warning',
        factoryPools: {
          accountEmail: 'droid@example.com',
          sampledAt: NOW_ISO,
          standard: {
            fiveHourUsedPct: 99.6,
            fiveHourResetAt: null,
            weeklyUsedPct: 99.6,
            weeklyResetAt: null,
            monthlyUsedPct: 99.6,
            monthlyResetAt: null,
            effectiveUsedPct: 99.6,
            effectiveRemainingPct: 1,
            exhausted: false,
            warning: true,
            primaryResetAt: null,
          },
          core: {
            fiveHourUsedPct: 20,
            fiveHourResetAt: null,
            weeklyUsedPct: 30,
            weeklyResetAt: null,
            monthlyUsedPct: 10,
            monthlyResetAt: null,
            effectiveUsedPct: 30,
            effectiveRemainingPct: 70,
            exhausted: false,
            warning: false,
            primaryResetAt: null,
          },
        },
      },
    });

    vi.spyOn(modelChannelsApi, 'probe').mockRejectedValue(
      new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }),
    );
    vi.spyOn(modelChannelsApi, 'update').mockRejectedValue(
      new ApiError(408, 'Request timed out', undefined, { isTimeout: true }),
    );
    vi.spyOn(modelChannelsApi, 'remove').mockRejectedValue(new ApiError(503, 'Host offline'));
    vi.spyOn(modelChannelsApi, 'create').mockRejectedValue(
      new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelChannelsPanel
          hosts={[makeHost()]}
          channels={[factoryChannel]}
          onChanged={vi.fn()}
        />,
      );
    });

    // Safe % clamping on 99.6% used factory pool: renders 余 1% (never 0%!)
    const card = container.querySelector('[data-testid="channel-card-droid-996"]')!;
    expect(card.textContent).toContain('5h 余 1%');
    expect(card.textContent).toContain('周余 1%');
    expect(card.textContent).toContain('月余 1%');
    expect(card.textContent).not.toContain('余 0%');

    const findCardBtn = (label: string) =>
      Array.from(card.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes(label),
      )!;

    // 1. Failed card probe -> localized network error + dismissible Banner
    await act(async () => {
      findCardBtn('测试连通').click();
      await Promise.resolve();
    });
    let alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('网络连接中断');
    expect(alerts[0]!.textContent).not.toContain('Failed to fetch');
    act(() => {
      alerts[0]!.querySelector<HTMLButtonElement>('.cc-banner-close')!.click();
    });
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

    // 2. Failed toggle -> localized timeout error + dismissible Banner
    await act(async () => {
      findCardBtn('停用').click();
      await Promise.resolve();
    });
    alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('超时');
    expect(alerts[0]!.textContent).not.toContain('Request timed out');
    act(() => {
      alerts[0]!.querySelector<HTMLButtonElement>('.cc-banner-close')!.click();
    });
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

    // 3. Failed delete (two-step confirm) -> localized offline error + dismissible Banner
    act(() => {
      findCardBtn('删除').click();
    });
    await act(async () => {
      findCardBtn('确认删除？').click();
      await Promise.resolve();
    });
    alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('离线');
    expect(alerts[0]!.textContent).not.toContain('Host offline');
    act(() => {
      alerts[0]!.querySelector<HTMLButtonElement>('.cc-banner-close')!.click();
    });
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

    // 4. Open form -> failed save renders ONLY 1 role="alert" (no duplicate top banner) and supports onDismiss
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-channel-opener="create"]')!.click();
    });
    const anthropicChip = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-channel-preset-chips button'),
    ).find((b) => b.textContent?.includes('Anthropic'))!;
    act(() => {
      anthropicChip.click();
    });
    const keyInput = container.querySelector<HTMLInputElement>(
      '.v3-channel-form-card input[type="password"]',
    )!;
    act(() => {
      setInputValue(keyInput, 'sk-ant-save-fail');
    });
    const form = container.querySelector<HTMLFormElement>('.v3-channel-form-card')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('网络连接中断');
    expect(alerts[0]!.textContent).not.toContain('Failed to fetch');

    const closeAlertBtn = alerts[0]!.querySelector<HTMLButtonElement>('.cc-banner-close')!;
    expect(closeAlertBtn).toBeTruthy();
    act(() => {
      closeAlertBtn.click();
    });
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

    // 5. Failed form probe also localizes via formatUiError and supports onDismiss
    const formProbeBtn = Array.from(form.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('测试连接'),
    )!;
    await act(async () => {
      formProbeBtn.click();
      await Promise.resolve();
    });
    alerts = container.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.textContent).toContain('网络连接中断');
    act(() => {
      alerts[0]!.querySelector<HTMLButtonElement>('.cc-banner-close')!.click();
    });
    expect(container.querySelectorAll('[role="alert"]')).toHaveLength(0);

    act(() => root.unmount());
  });
});

describe('CodexQuotaInfoPopover Topmost Stacking, Mobile Body Lock & Copy Status (CodexQuotaInfoPopover.tsx)', () => {
  it('acquires body.v3-model-sheet-open on mobile open and releases it cleanly on close and on direct unmount', () => {
    restoreViewport?.();
    restoreViewport = mockViewport(375, 'coarse', 812);
    const disp = resolveQuotaDisplay(makeCodexQuota(), Date.parse(NOW_ISO));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<CodexQuotaInfoButton disp={disp} hostName="MAC-DEV" />);
    });
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

    const trigger = container.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!;
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('.v4-quota-info-popover.is-mobile-sheet')).toBeTruthy();
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);

    // Closing via close button releases body lock
    const closeBtn = document.body.querySelector<HTMLButtonElement>('.v4-quota-info-close')!;
    act(() => {
      closeBtn.click();
    });
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeNull();
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

    // Re-open and unmount directly while open -> releases body lock cleanly
    act(() => {
      trigger.click();
    });
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
    // Drain BackDismiss stack cleanly or unmount directly
    act(() => {
      root.unmount();
    });
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
  });

  it('yields Escape and Tab cleanly to .cc-feedback-backdrop (FeedbackModal) above both mobile sheet and standalone desktop popover', () => {
    const disp = resolveQuotaDisplay(makeCodexQuota(), Date.parse(NOW_ISO));

    // Case A: Mobile sheet under FeedbackModal (.cc-feedback-backdrop)
    restoreViewport?.();
    restoreViewport = mockViewport(375, 'coarse', 812);
    const mobileContainer = document.createElement('div');
    document.body.appendChild(mobileContainer);
    const mobileRoot = createRoot(mobileContainer);

    act(() => {
      mobileRoot.render(<CodexQuotaInfoButton disp={disp} hostName="MAC-DEV" />);
    });
    act(() => {
      mobileContainer.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!.click();
    });
    expect(document.body.querySelector('.v4-quota-info-popover.is-mobile-sheet')).toBeTruthy();

    const feedbackBackdrop = document.createElement('div');
    feedbackBackdrop.className = 'v3-modal-backdrop cc-feedback-backdrop';
    feedbackBackdrop.setAttribute('role', 'dialog');
    feedbackBackdrop.setAttribute('aria-modal', 'true');
    const fbBtn = document.createElement('button');
    fbBtn.type = 'button';
    fbBtn.textContent = '提交反馈';
    feedbackBackdrop.appendChild(fbBtn);
    document.body.appendChild(feedbackBackdrop);
    fbBtn.focus();

    let escMobile!: KeyboardEvent;
    let tabMobile!: KeyboardEvent;
    act(() => {
      escMobile = dispatchKeyDown(window, 'Escape');
      tabMobile = dispatchKeyDown(window, 'Tab');
    });
    expect(escMobile.defaultPrevented).toBe(false);
    expect(tabMobile.defaultPrevented).toBe(false);
    expect(document.body.querySelector('.v4-quota-info-popover.is-mobile-sheet')).toBeTruthy();
    expect(document.activeElement).toBe(fbBtn);

    feedbackBackdrop.remove();
    act(() => {
      mobileRoot.unmount();
    });

    // Case B: Standalone desktop popover under FeedbackModal (.cc-feedback-backdrop)
    restoreViewport?.();
    restoreViewport = mockViewport(1440, 'fine', 900);
    const desktopContainer = document.createElement('div');
    document.body.appendChild(desktopContainer);
    const desktopRoot = createRoot(desktopContainer);

    act(() => {
      desktopRoot.render(<CodexQuotaInfoButton disp={disp} hostName="MAC-DEV" />);
    });
    act(() => {
      desktopContainer.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!.click();
    });
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeTruthy();

    document.body.appendChild(feedbackBackdrop);
    fbBtn.focus();

    let escDesktop!: KeyboardEvent;
    let tabDesktop!: KeyboardEvent;
    act(() => {
      escDesktop = dispatchKeyDown(window, 'Escape');
      tabDesktop = dispatchKeyDown(window, 'Tab');
    });
    expect(escDesktop.defaultPrevented).toBe(false);
    expect(tabDesktop.defaultPrevented).toBe(false);
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeTruthy();
    expect(document.activeElement).toBe(fbBtn);

    feedbackBackdrop.remove();
    act(() => {
      desktopRoot.unmount();
    });
  });

  it('handles Escape cleanly when desktop popover opens inside SettingsModal stacked over SecondaryModal, yields to any foreign higher [aria-modal="true"], and renders .v4-quota-info-copy-status without inline fontSize', () => {
    const disp = resolveQuotaDisplay(makeCodexQuota(), Date.parse(NOW_ISO));
    const onCloseSettings = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <>
          {/* Lower SecondaryModal underneath SettingsModal */}
          <div
            className="v3-modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="二级面板"
            style={{ zIndex: 100 }}
          >
            <div className="v3-modal-card">SecondaryModal</div>
          </div>
          {/* SettingsModal stacked ABOVE SecondaryModal */}
          <ModalShell onClose={onCloseSettings} zIndex={100}>
            <CodexQuotaInfoButton disp={disp} hostName="MAC-DEV" />
          </ModalShell>
        </>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!;
    act(() => {
      trigger.click();
    });

    const popover = document.body.querySelector<HTMLElement>('.v4-quota-info-popover')!;
    expect(popover).toBeTruthy();

    // .v4-quota-info-copy-status must not set inline fontSize (controlled by theme.css)
    const copyStatus = popover.querySelector<HTMLElement>('.v4-quota-info-copy-status')!;
    expect(copyStatus).toBeTruthy();
    expect(copyStatus.style.fontSize).toBe('');
    expect(copyStatus.getAttribute('style') ?? '').not.toContain('font-size');

    // Escape MUST close desktop popover even though SecondaryModal sits below SettingsModal!
    let escClose!: KeyboardEvent;
    act(() => {
      escClose = dispatchKeyDown(window, 'Escape');
    });
    expect(escClose.defaultPrevented).toBe(true);
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeNull();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Re-open desktop popover and mount a foreign higher [aria-modal="true"] (no .v3-modal-backdrop)
    act(() => {
      trigger.click();
    });
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeTruthy();

    const higherForeignModal = document.createElement('div');
    higherForeignModal.setAttribute('role', 'dialog');
    higherForeignModal.setAttribute('aria-modal', 'true');
    higherForeignModal.style.zIndex = '120';
    higherForeignModal.textContent = 'Foreign Higher Dialog';
    document.body.appendChild(higherForeignModal);

    let escHigher!: KeyboardEvent;
    act(() => {
      escHigher = dispatchKeyDown(window, 'Escape');
    });
    expect(escHigher.defaultPrevented).toBe(false);
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeTruthy();

    // Equal z-index foreign [aria-modal="true"] placed AFTER SettingsModal in DOM also blocks Escape
    higherForeignModal.style.zIndex = '100';
    let escEqualFollowing!: KeyboardEvent;
    act(() => {
      escEqualFollowing = dispatchKeyDown(window, 'Escape');
    });
    expect(escEqualFollowing.defaultPrevented).toBe(false);
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeTruthy();

    higherForeignModal.remove();
    act(() => root.unmount());
  });
});

describe('QuotaPage Inline Add-Member Escape Isolation, Groups Loading/Retry & Honest Copy (QuotaPage.tsx)', () => {
  it('renders dedicated model-groups loading state, error StatePanel retry, and Banner retry when embedded with liveQuotas', async () => {
    let rejectFirst!: (err: unknown) => void;
    const sampleGroups: ModelGroupItem[] = [
      {
        id: 'mg_coding_tier',
        slug: 'coding-tier',
        name: '主力编码组',
        kind: 'equivalence',
        members: [{ harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' }],
      },
    ];
    const liveItem = makeCodexQuota();

    const getSpy = vi
      .spyOn(quotasApi, 'get')
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockRejectedValueOnce(new ApiError(503, 'Host offline'))
      .mockResolvedValueOnce({ items: [liveItem], groups: sampleGroups });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<QuotaPage hosts={[makeHost()]} liveQuotas={[liveItem]} embedded />);
    });

    // While groups request is pending, live host quota renders alongside dedicated groups loading StatePanel
    expect(container.textContent).toContain('MAC-DEV');
    expect(container.textContent).toContain('正在加载等价模型组与备选链…');

    // Initial load rejects -> shows error StatePanel with Retry AND top error Banner with Retry (items.length > 0)
    await act(async () => {
      rejectFirst(new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain('加载等价模型组失败');
    const banner = container.querySelector<HTMLElement>('.cc-banner-error')!;
    expect(banner).toBeTruthy();
    const bannerRetryBtn = Array.from(banner.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重试',
    )!;
    expect(bannerRetryBtn).toBeTruthy();

    // Clicking Banner Retry invokes quotasApi.get (#2)
    await act(async () => {
      bannerRetryBtn.click();
      await Promise.resolve();
    });
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('离线');

    // Clicking error StatePanel "重试加载" invokes quotasApi.get (#3) and recovers cleanly
    const panelRetryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重试加载',
    )!;
    expect(panelRetryBtn).toBeTruthy();
    await act(async () => {
      panelRetryBtn.click();
      await Promise.resolve();
    });
    expect(getSpy).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('主力编码组');
    expect(container.querySelector('.cc-banner-error')).toBeNull();

    act(() => root.unmount());
  });

  it('sets data-escape-trap on add-member box, isolates Escape from SettingsModal, locks while saving, yields to higher modals & IME 229, restores focus, exposes input aria-label, and formats at/past weekly reset as 即将重置', async () => {
    const pastIso = new Date(Date.now() - 15_000).toISOString();
    const weeklyResetQuota: QuotaStateItem = {
      id: 'qst_weekly_now',
      hostId: 'h_mac',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 45,
      status: 'normal',
      resetAt: pastIso,
      source: 'active_rpc',
      detail: {
        primaryUsedPercent: 45,
        windowDurationMins: 300,
        primaryResetAt: pastIso,
        weeklyPercent: 60,
        secondaryWindowDurationMins: 10080,
        secondaryResetAt: pastIso,
      },
      updatedAt: NOW_ISO,
    };
    const sampleGroups: ModelGroupItem[] = [
      {
        id: 'mg_coding_tier',
        slug: 'coding-tier',
        name: '主力编码组',
        kind: 'equivalence',
        members: [{ harness: 'codex', channelId: null, model: 'gpt-5.4', effort: 'high' }],
      },
    ];

    vi.spyOn(quotasApi, 'get').mockResolvedValue({
      items: [weeklyResetQuota],
      groups: sampleGroups,
    });
    let rejectSave!: (err: unknown) => void;
    vi.spyOn(quotasApi, 'updateGroup').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject;
        }),
    );

    const onCloseSettings = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ModalShell onClose={onCloseSettings}>
          <QuotaPage hosts={[makeHost()]} liveQuotas={[weeklyResetQuota]} embedded />
        </ModalShell>,
      );
      await Promise.resolve();
    });

    // Weekly & primary reset at/past now renders honest "即将重置" (never "重置 即将重置" or "即将重置 后重置")
    const weeklyRow = container.querySelector('.v3-quota-window-row');
    expect(weeklyRow?.textContent).toContain('即将重置');
    expect(weeklyRow?.textContent).not.toContain('重置 即将重置');
    expect(weeklyRow?.textContent).not.toContain('即将重置 后重置');
    expect(container.textContent).not.toContain('重置 即将重置');

    // Open "+ 添加成员" box
    const addTrigger = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('+ 添加成员'),
    )!;
    expect(addTrigger).toBeTruthy();
    act(() => {
      addTrigger.focus();
      addTrigger.click();
    });

    const addBox = container.querySelector<HTMLElement>('[data-escape-trap="true"]')!;
    expect(addBox).toBeTruthy();

    // Model input exposes descriptive aria-label
    const modelInput = addBox.querySelector<HTMLInputElement>('input[list^="quota-models-"]')!;
    expect(modelInput).toBeTruthy();
    expect(modelInput.getAttribute('aria-label')).toBe('为「主力编码组」输入或选择模型 ID');

    // IME 229 Escape is ignored
    act(() => {
      dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      dispatchKeyDown(window, 'Escape', { isComposing: true });
    });
    expect(container.querySelector('[data-escape-trap="true"]')).toBeTruthy();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Yield Escape to higher stacked modal above SettingsModal
    const higherModal = document.createElement('div');
    higherModal.className = 'v3-modal-backdrop v3-shortcuts-backdrop';
    higherModal.setAttribute('role', 'dialog');
    higherModal.setAttribute('aria-modal', 'true');
    higherModal.style.zIndex = '130';
    document.body.appendChild(higherModal);

    let escYield!: KeyboardEvent;
    act(() => {
      escYield = dispatchKeyDown(window, 'Escape');
    });
    expect(escYield.defaultPrevented).toBe(false);
    expect(container.querySelector('[data-escape-trap="true"]')).toBeTruthy();
    higherModal.remove();

    // Lock Escape while savingGroupSlug === addingSlug
    act(() => {
      setInputValue(modelInput, 'gpt-5.4-mini');
    });
    const confirmAddBtn = Array.from(addBox.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('确认添加'),
    )!;
    act(() => {
      confirmAddBtn.click();
    });
    expect(confirmAddBtn.textContent).toContain('保存中…');

    let escBusy!: KeyboardEvent;
    act(() => {
      escBusy = dispatchKeyDown(window, 'Escape');
    });
    expect(escBusy.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-escape-trap="true"]')).toBeTruthy();
    expect(onCloseSettings).not.toHaveBeenCalled();

    // Reject save so box stays open and idle again
    await act(async () => {
      rejectSave(new ApiError(500, '保存超时'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('[data-escape-trap="true"]')).toBeTruthy();

    // Capture-phase Escape closes ONLY the add box, never SettingsModal, and restores focus to trigger
    let escClose!: KeyboardEvent;
    act(() => {
      escClose = dispatchKeyDown(window, 'Escape');
    });
    expect(escClose.defaultPrevented).toBe(true);
    expect(container.querySelector('[data-escape-trap="true"]')).toBeNull();
    expect(onCloseSettings).not.toHaveBeenCalled();
    const restoredTrigger = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('+ 添加成员'));
    expect(document.activeElement).toBe(restoredTrigger);

    act(() => root.unmount());
  });
});

describe('SubscriptionQuotaDashboard Custom Editor Escape/Validation, Filter Loading, ARIA Group, Honest Copy & Safe % (SubscriptionQuotaDashboard.tsx)', () => {
  it('uses role="group" (never role="img") with .is-dense for >10 buckets, uses var(--harness-ds-fg) for dsh, sets aria-valuenow=0 on exhausted gauge, formats past projected exhaustion as 即将触顶, and displays 99.6% sub-pool as 余 1%', async () => {
    const pastExhaustionIso = new Date(Date.now() - 10_000).toISOString();
    const dashboard = makeDashboard({
      summary: {
        ...makeDashboard().summary,
        constrainedCount: 1,
        earliestProjectedExhaustion: {
          title: 'Codex 订阅',
          harness: 'codex',
          window: '5h',
          at: pastExhaustionIso,
        },
      },
      items: [
        makeSubCard({
          window5h: makeGauge({
            status: 'exhausted',
            usedPercent: 100,
            remainingPercent: 5, // even if stale remainingPercent is nonzero, exhausted forces aria-valuenow=0
          }),
          pools: [],
          subPools: [
            {
              key: 'core',
              label: 'Droid Core',
              fiveHourUsedPct: 99.6,
              fiveHourResetAt: null,
              weeklyUsedPct: 99.6,
              weeklyResetAt: null,
              monthlyUsedPct: null,
              monthlyResetAt: null,
              equivalentCostUsd7d: 18.5,
              sharePct7d: 62,
            },
          ],
        }),
      ],
    });
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(dashboard);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscriptionQuotaDashboard hosts={[makeHost()]} />);
      await Promise.resolve();
    });

    // 1. Timeline charts use role="group" (NEVER role="img"), .is-dense when > 10 buckets
    expect(container.querySelector('[role="img"]')).toBeNull();
    const charts = Array.from(container.querySelectorAll<HTMLElement>('.cc-sub-chart-bars'));
    expect(charts).toHaveLength(2);
    expect(charts[0]!.getAttribute('role')).toBe('group');
    expect(charts[0]!.classList.contains('is-dense')).toBe(true); // 12 buckets > 10
    expect(charts[0]!.querySelectorAll('button.cc-sub-bar-col')).toHaveLength(12);
    expect(charts[1]!.getAttribute('role')).toBe('group');
    expect(charts[1]!.classList.contains('is-dense')).toBe(false); // 7 buckets <= 10
    expect(charts[1]!.querySelectorAll('button.cc-sub-bar-col')).toHaveLength(7);

    // 2. HARNESS_COLORS.dsh uses var(--harness-ds-fg) and zero hardcoded #14b8a6 in source
    const firstBarSegs = Array.from(
      charts[0]!.querySelectorAll<HTMLElement>('.cc-sub-bar-col:first-child .cc-sub-bar-seg'),
    );
    expect(
      firstBarSegs.some(
        (seg) =>
          seg.style.background === 'var(--harness-ds-fg)' ||
          (seg.getAttribute('style') ?? '').includes('var(--harness-ds-fg)'),
      ),
    ).toBe(true);
    const dashboardSrc = fs.readFileSync(
      path.resolve(__dirname, './SubscriptionQuotaDashboard.tsx'),
      'utf8',
    );
    expect(dashboardSrc).toContain("dsh: 'var(--harness-ds-fg)'");
    expect(dashboardSrc.toLowerCase()).not.toContain('#14b8a6');

    // 3. Exhausted gauge sets aria-valuenow={0}
    const gauge5h = container.querySelector<HTMLElement>(
      '[role="progressbar"][aria-label="5h 窗口额度剩余额度"]',
    )!;
    expect(gauge5h).toBeTruthy();
    expect(gauge5h.getAttribute('aria-valuenow')).toBe('0');

    // 4. Projected exhaustion at/past now renders 即将触顶 (never "约 即将重置 触顶")
    expect(container.textContent).toContain('即将触顶');
    expect(container.textContent).not.toContain('约 即将重置');
    expect(container.textContent).not.toContain('即将重置 触顶');

    // 5. 99.6% used sub-pool renders 余 1% (never 0%)
    const subPoolChip = container.querySelector('.cc-sub-pool-chip')!;
    expect(subPoolChip.textContent).toContain('5h 余 1%');
    expect(subPoolChip.textContent).toContain('周余 1%');
    expect(subPoolChip.textContent).not.toContain('余 0%');

    act(() => root.unmount());
  });

  it('displays 切换主机中… (role="status") without blanking existing cards while switching hostFilter and drops stale out-of-order responses', async () => {
    const winHost = makeHost({ id: 'h_win', name: 'DESKTOP-WIN' });
    const macHost = makeHost({ id: 'h_mac', name: 'MAC-DEV' });

    const allDash = makeDashboard({
      items: [
        makeSubCard({ key: 'k_win', scopeKey: 'host:h_win::antigravity', hostId: 'h_win', hostName: 'DESKTOP-WIN' }),
        makeSubCard({ key: 'k_mac', scopeKey: 'host:h_mac::antigravity', hostId: 'h_mac', hostName: 'MAC-DEV' }),
      ],
    });
    const winDash = makeDashboard({
      items: [
        makeSubCard({ key: 'k_win', scopeKey: 'host:h_win::antigravity', hostId: 'h_win', hostName: 'DESKTOP-WIN' }),
      ],
    });
    const macDash = makeDashboard({
      items: [
        makeSubCard({ key: 'k_mac', scopeKey: 'host:h_mac::antigravity', hostId: 'h_mac', hostName: 'MAC-DEV' }),
      ],
    });

    let resolveReqA!: (res: SubscriptionQuotaDashboardResponse) => void;
    let resolveReqB!: (res: SubscriptionQuotaDashboardResponse) => void;
    vi.spyOn(usageApi, 'subscriptions')
      .mockResolvedValueOnce(allDash)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReqA = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReqB = resolve;
          }),
      );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubscriptionQuotaDashboard hosts={[winHost, macHost]} />);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('主机 DESKTOP-WIN');
    expect(container.textContent).toContain('主机 MAC-DEV');

    // Switch hostFilter -> h_win (fires reqA, pending)
    const hostSelect = container.querySelector<HTMLButtonElement>(
      'button[aria-label="按宿主机筛选订阅额度"]',
    )!;
    act(() => {
      hostSelect.click();
    });
    const winOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('DESKTOP-WIN'),
    )!;
    act(() => {
      winOpt.click();
    });

    // Shows "切换主机中…" with role="status" WITHOUT blanking existing cards
    const loadingPill = container.querySelector<HTMLElement>('.cc-sub-filter-loading');
    expect(loadingPill).toBeTruthy();
    expect(loadingPill?.getAttribute('role')).toBe('status');
    expect(loadingPill?.textContent).toContain('切换主机中…');
    const contentWrap = container.querySelector<HTMLElement>('.cc-sub-content')!;
    expect(contentWrap.classList.contains('is-filtering')).toBe(true);
    expect(contentWrap.getAttribute('aria-busy')).toBe('true');
    expect(container.querySelectorAll('.cc-sub-card')).toHaveLength(2);

    // Before reqA resolves, switch hostFilter -> h_mac (fires reqB)
    act(() => {
      hostSelect.click();
    });
    const macOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (el) => el.textContent?.includes('MAC-DEV'),
    )!;
    act(() => {
      macOpt.click();
    });

    // Resolve newer reqB FIRST -> updates to MAC-DEV only and clears loading indicator
    await act(async () => {
      resolveReqB(macDash);
      await Promise.resolve();
    });
    expect(container.querySelector('.cc-sub-filter-loading')).toBeNull();
    expect(container.textContent).toContain('主机 MAC-DEV');
    expect(container.textContent).not.toContain('主机 DESKTOP-WIN');

    // Now resolve stale reqA LATE -> MUST be dropped by fetchSeqRef!
    await act(async () => {
      resolveReqA(winDash);
      await Promise.resolve();
    });
    expect(container.textContent).toContain('主机 MAC-DEV');
    expect(container.textContent).not.toContain('主机 DESKTOP-WIN');

    act(() => root.unmount());
  });

  it('sets data-escape-trap on .cc-sub-custom-editor, validates invalid budgets inline with aria-invalid, ignores Enter on Cancel button, yields Escape to StudioSelect/higher modals/IME 229, locks while saving, and restores focus to plan select', async () => {
    vi.spyOn(usageApi, 'subscriptions').mockResolvedValue(makeDashboard());
    let rejectSave!: (err: unknown) => void;
    const upsertSpy = vi.spyOn(usageApi, 'upsertSubscriptionPlan').mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectSave = reject;
        }),
    );

    const onCloseParent = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ModalShell onClose={onCloseParent}>
          <SubscriptionQuotaDashboard hosts={[makeHost()]} />
        </ModalShell>,
      );
      await Promise.resolve();
    });

    const planSelect = container.querySelector<HTMLButtonElement>(
      '.cc-sub-plan-picker .cc-sub-plan-select',
    )!;
    expect(planSelect).toBeTruthy();

    // Open custom budget editor
    act(() => {
      planSelect.click();
    });
    const customOpt = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[role="option"]'),
    ).find((el) => el.textContent?.includes('自定义 5h / 周额度预算'))!;
    act(() => {
      customOpt.click();
    });

    const editor = container.querySelector<HTMLElement>('.cc-sub-custom-editor')!;
    expect(editor).toBeTruthy();
    expect(editor.getAttribute('data-escape-trap')).toBe('true');

    const numInputs = Array.from(editor.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    expect(numInputs).toHaveLength(2);
    const [input5h, inputWeekly] = numInputs;

    // Invalid budget validation: inline .cc-sub-custom-error[role="alert"] + aria-invalid="true"
    act(() => {
      setInputValue(input5h!, '0');
      setInputValue(inputWeekly!, '-5');
    });
    const saveBtn = Array.from(editor.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('保存自定义额度'),
    )!;
    act(() => {
      saveBtn.click();
    });
    expect(upsertSpy).not.toHaveBeenCalled();
    const inlineErr = editor.querySelector<HTMLElement>('.cc-sub-custom-error');
    expect(inlineErr).toBeTruthy();
    expect(inlineErr?.getAttribute('role')).toBe('alert');
    expect(inlineErr?.textContent).toContain('大于 0');
    expect(input5h!.getAttribute('aria-invalid')).toBe('true');
    expect(inputWeekly!.getAttribute('aria-invalid')).toBe('true');

    // Editing input clears inline error and aria-invalid
    act(() => {
      setInputValue(input5h!, '90');
      setInputValue(inputWeekly!, '600');
    });
    expect(editor.querySelector('.cc-sub-custom-error')).toBeNull();
    expect(input5h!.hasAttribute('aria-invalid')).toBe(false);
    expect(inputWeekly!.hasAttribute('aria-invalid')).toBe(false);

    // Pressing Enter while focused on Cancel <button> MUST NOT trigger handleSaveCustomBudget
    const cancelBtn = Array.from(editor.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '取消',
    )!;
    expect(cancelBtn).toBeTruthy();
    cancelBtn.focus();
    let enterOnCancel!: KeyboardEvent;
    act(() => {
      enterOnCancel = dispatchKeyDown(cancelBtn, 'Enter');
    });
    expect(enterOnCancel.defaultPrevented).toBe(false);
    expect(upsertSpy).not.toHaveBeenCalled();

    // Yield Escape to IME 229
    act(() => {
      dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      dispatchKeyDown(window, 'Escape', { isComposing: true });
    });
    expect(container.querySelector('.cc-sub-custom-editor')).toBeTruthy();

    // Yield Escape to an open .cc-studio-select-menu
    const hostSelect = container.querySelector<HTMLButtonElement>(
      'button[aria-label="按宿主机筛选订阅额度"]',
    )!;
    act(() => {
      hostSelect.click();
    });
    expect(document.body.querySelector('.cc-studio-select-menu')).toBeTruthy();
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(document.body.querySelector('.cc-studio-select-menu')).toBeNull();
    expect(container.querySelector('.cc-sub-custom-editor')).toBeTruthy();
    expect(onCloseParent).not.toHaveBeenCalled();

    // Yield Escape to a higher stacked modal
    const higherModal = document.createElement('div');
    higherModal.className = 'v3-modal-backdrop v3-shortcuts-backdrop';
    higherModal.setAttribute('role', 'dialog');
    higherModal.setAttribute('aria-modal', 'true');
    higherModal.style.zIndex = '130';
    document.body.appendChild(higherModal);

    let escYieldHigher!: KeyboardEvent;
    act(() => {
      escYieldHigher = dispatchKeyDown(window, 'Escape');
    });
    expect(escYieldHigher.defaultPrevented).toBe(false);
    expect(container.querySelector('.cc-sub-custom-editor')).toBeTruthy();
    higherModal.remove();

    // Lock Escape while saving custom budget
    act(() => {
      saveBtn.click();
    });
    expect(upsertSpy).toHaveBeenCalledTimes(1);
    let escSaving!: KeyboardEvent;
    act(() => {
      escSaving = dispatchKeyDown(window, 'Escape');
    });
    expect(escSaving.defaultPrevented).toBe(true);
    expect(container.querySelector('.cc-sub-custom-editor')).toBeTruthy();
    expect(onCloseParent).not.toHaveBeenCalled();

    // Reject save -> shows localized inline error and unlocks Escape
    await act(async () => {
      rejectSave(new ApiError(0, 'Failed to fetch', undefined, { isNetwork: true }));
      await Promise.resolve();
    });
    expect(editor.querySelector('.cc-sub-custom-error[role="alert"]')?.textContent).toContain(
      '网络连接中断',
    );

    // Topmost idle Escape closes ONLY the custom editor and restores focus to plan select
    let escClose!: KeyboardEvent;
    act(() => {
      escClose = dispatchKeyDown(window, 'Escape');
    });
    expect(escClose.defaultPrevented).toBe(true);
    expect(container.querySelector('.cc-sub-custom-editor')).toBeNull();
    expect(onCloseParent).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(planSelect);

    act(() => root.unmount());
  });
});

describe('6-Theme Contrast, WebKit Flex & Touch Cascade CSS Guards (theme.css)', () => {
  const themeCss = fs
    .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
    .replace(/\r\n/g, '\n');

  function extractAllMediaBlocks(mediaHeader: string, fromIdx = 0): string[] {
    const blocks: string[] = [];
    let cursor = fromIdx;
    while (true) {
      const start = themeCss.indexOf(mediaHeader, cursor);
      if (start < 0) break;
      const braceStart = themeCss.indexOf('{', start);
      if (braceStart < 0) break;
      let depth = 0;
      let end = -1;
      for (let i = braceStart; i < themeCss.length; i += 1) {
        const ch = themeCss[i]!;
        if (ch === '{') depth += 1;
        else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end < 0) break;
      blocks.push(themeCss.slice(braceStart + 1, end));
      cursor = end + 1;
    }
    return blocks;
  }

  it('enforces WebKit flex scrolling on .v4-quota-info-body, 6-theme contrast on .v4-quota-info-btn.has-reset-cards, and removes obsolete coarse-pointer :hover reset', () => {
    expect(themeCss).toMatch(/\.v4-quota-info-body\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;/s);
    expect(themeCss).toMatch(/\.v4-quota-info-btn\.has-reset-cards\s*\{[^}]*color:\s*var\(--ink\);/s);
    expect(themeCss).toMatch(/\.v4-quota-info-btn\.has-reset-cards svg\s*\{[^}]*color:\s*var\(--accent\);/s);

    // Verify no coarse-pointer @media block contains obsolete .v4-quota-info-btn:hover reset
    const coarseBlocks = extractAllMediaBlocks('@media (hover: none), (pointer: coarse)');
    expect(coarseBlocks.length).toBeGreaterThan(0);
    for (const body of coarseBlocks) {
      expect(body).not.toContain('.v4-quota-info-btn:hover');
    }
  });

  it('enforces authoritative coarse-pointer touch target sizing for channel URL copy, key toggle, and quota member action buttons', () => {
    const authoritativeMarker = 'Authoritative Mobile & iPhone Safari Responsive Overrides';
    const authIdx = themeCss.indexOf(authoritativeMarker);
    expect(authIdx).toBeGreaterThan(-1);

    const coarseCombined = extractAllMediaBlocks(
      '@media (hover: none), (pointer: coarse)',
      authIdx,
    ).join('\n');
    expect(coarseCombined).toBeTruthy();

    expect(coarseCombined).toMatch(
      /\.cc-mini-btn\.v3-channel-url-copy-btn\s*\{[^}]*min-width:\s*36px\s*!important;[^}]*min-height:\s*36px\s*!important;/s,
    );
    expect(coarseCombined).toMatch(
      /\.cc-mini-btn\.v3-channel-key-toggle-btn\s*\{[^}]*min-height:\s*40px\s*!important;/s,
    );
    expect(coarseCombined).toMatch(
      /\.cc-btn-sm\.cc-quota-member-act-btn\s*\{[^}]*min-width:\s*38px\s*!important;[^}]*min-height:\s*38px\s*!important;/s,
    );
    expect(coarseCombined).toMatch(
      /\.cc-btn-sm\.cc-quota-member-act-btn\.is-armed\s*\{[^}]*min-width:\s*auto\s*!important;/s,
    );
  });

  it('enforces <=420px single-column KPI grid, <=640px scrollable dense timeline bars, and :focus-visible rings across all 5 interactive selectors', () => {
    const bp420All = extractAllMediaBlocks('@media (max-width: 420px)').join('\n');
    expect(bp420All).toMatch(
      /\.cc-sub-shell\s+\.cc-sub-kpi-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/s,
    );

    const bp640All = extractAllMediaBlocks('@media (max-width: 640px)').join('\n');
    expect(bp640All).toMatch(
      /\.cc-sub-chart-bars\.is-dense\s*\{[^}]*overflow-x:\s*auto;/s,
    );

    const focusVisibleSelectors = [
      /\.v4-quota-info-popover:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/s,
      /\.cc-sub-bar-col:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/s,
      /\.cc-sub-rules-summary:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/s,
      /\.v3-channel-preset-card:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/s,
      /\.v3-channel-collapse-trigger:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);/s,
    ];
    for (const pattern of focusVisibleSelectors) {
      expect(themeCss).toMatch(pattern);
    }
  });
});
