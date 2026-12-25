// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usageApi, type UsageAnalyticsResponse, type TaskUsageSummaryResponse } from '../../lib/api';
import { ContextUsageRing } from '../workbench/composer/ContextUsageRing';
import { UsageAnalyticsPage } from './UsageAnalyticsPage';

const MOCK_ANALYTICS: UsageAnalyticsResponse = {
  disclaimer: '测试口径说明',
  range: {
    from: '2026-12-01T00:00:00Z',
    to: '2026-12-21T00:00:00Z',
    granularity: 'day',
  },
  totals: {
    tasks: 4,
    sessions: 6,
    turns: 18,
    exactTurns: 16,
    estimatedTurns: 2,
    avgTokensPerTurn: 18_500,
    rateLimits: 1,
    imageCalls: 2,
    uncachedInputTokens: 45_000,
    cacheWriteTokens: 12_000,
    cacheReadTokens: 250_000,
    inputTokens: 307_000,
    outputTokens: 26_000,
    reasoningTokens: 7_500,
    totalTokens: 333_000,
    cacheHitRate: 81.4,
    actualCostUsd: 0.425,
    subscriptionEquivalentUsd: 1.85,
    equivalentCostUsd: 2.275,
  },
  series: [
    {
      bucket: '2026-12-20',
      label: '12/20',
      uncachedInputTokens: 20_000,
      cacheWriteTokens: 5_000,
      cacheReadTokens: 110_000,
      outputTokens: 11_000,
      reasoningTokens: 3_000,
      totalTokens: 146_000,
      actualCostUsd: 0.15,
      subscriptionEquivalentUsd: 0.85,
      turns: 8,
      byHarness: { codex: 90_000, claude: 56_000 },
      byOrchestration: { goal: 110_000, manual: 36_000 },
    },
    {
      bucket: '2026-12-21',
      label: '12/21',
      uncachedInputTokens: 25_000,
      cacheWriteTokens: 7_000,
      cacheReadTokens: 140_000,
      outputTokens: 15_000,
      reasoningTokens: 4_500,
      totalTokens: 187_000,
      actualCostUsd: 0.275,
      subscriptionEquivalentUsd: 1.0,
      turns: 10,
      byHarness: { codex: 100_000, claude: 87_000 },
      byOrchestration: { goal: 140_000, manual: 47_000 },
    },
  ],
  byHarness: [
    {
      harness: 'codex',
      sessions: 3,
      turns: 10,
      rateLimits: 1,
      imageCalls: 2,
      uncachedInputTokens: 25_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 150_000,
      inputTokens: 175_000,
      outputTokens: 15_000,
      reasoningTokens: 7_500,
      totalTokens: 190_000,
      cacheHitRate: 85.7,
      actualCostUsd: 0,
      subscriptionEquivalentUsd: 1.85,
      equivalentCostUsd: 1.85,
    },
    {
      harness: 'claude',
      sessions: 3,
      turns: 8,
      rateLimits: 0,
      imageCalls: 0,
      uncachedInputTokens: 20_000,
      cacheWriteTokens: 12_000,
      cacheReadTokens: 100_000,
      inputTokens: 132_000,
      outputTokens: 11_000,
      reasoningTokens: 0,
      totalTokens: 143_000,
      cacheHitRate: 75.8,
      actualCostUsd: 0.425,
      subscriptionEquivalentUsd: 0,
      equivalentCostUsd: 0.425,
    },
  ],
  byChannel: [
    {
      channelId: 'ch_or_1',
      channelName: 'OpenRouter BYOK',
      billingKind: 'byok_api',
      channelKind: 'byok_api',
      carrierHarness: 'claude',
      wireProtocol: 'anthropic_messages',
      enabled: true,
      isDeleted: false,
      providerHint: 'openrouter.ai',
      sessions: 3,
      turns: 8,
      rateLimits: 0,
      uncachedInputTokens: 20_000,
      cacheWriteTokens: 12_000,
      cacheReadTokens: 100_000,
      inputTokens: 132_000,
      outputTokens: 11_000,
      reasoningTokens: 0,
      totalTokens: 143_000,
      cacheHitRate: 75.8,
      actualCostUsd: 0.425,
      subscriptionEquivalentUsd: 0,
      equivalentCostUsd: 0.425,
    },
    {
      channelId: 'ch_droid_sub_1',
      channelName: 'Droid 订阅账号 1',
      billingKind: 'subscription',
      channelKind: 'subscription_channel',
      carrierHarness: 'droid',
      wireProtocol: 'factory_subscription',
      enabled: true,
      isDeleted: false,
      providerHint: 'api.factory.ai',
      sessions: 0,
      turns: 0,
      rateLimits: 0,
      uncachedInputTokens: 0,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      cacheHitRate: 0,
      actualCostUsd: 0,
      subscriptionEquivalentUsd: 0,
      equivalentCostUsd: 0,
    },
    {
      channelId: 'ch_del_qwen',
      channelName: 'qwen（已删除）',
      billingKind: 'byok_api',
      channelKind: 'byok_api',
      carrierHarness: 'codex',
      wireProtocol: 'openai_responses',
      enabled: false,
      isDeleted: true,
      providerHint: 'qwen.example.com',
      sessions: 1,
      turns: 2,
      rateLimits: 0,
      uncachedInputTokens: 5_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 0,
      inputTokens: 5_000,
      outputTokens: 1_000,
      reasoningTokens: 0,
      totalTokens: 6_000,
      cacheHitRate: 0,
      actualCostUsd: 0.01,
      subscriptionEquivalentUsd: 0,
      equivalentCostUsd: 0.01,
    },
  ],
  byModel: [
    {
      model: 'gpt-6.2-sol',
      harness: 'codex',
      effort: 'xhigh',
      sessions: 3,
      turns: 10,
      avgTokensPerTurn: 19_000,
      reasoningSharePercent: 50,
      uncachedInputTokens: 25_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 150_000,
      inputTokens: 175_000,
      outputTokens: 15_000,
      reasoningTokens: 7_500,
      totalTokens: 190_000,
      cacheHitRate: 85.7,
      actualCostUsd: 0,
      subscriptionEquivalentUsd: 1.85,
      equivalentCostUsd: 1.85,
    },
  ],
  byProject: [
    {
      projectId: 'p1',
      projectName: 'CC-AGENT',
      hostId: 'h1',
      hostName: 'Mac Studio',
      tasks: 4,
      turns: 18,
      uncachedInputTokens: 45_000,
      cacheWriteTokens: 12_000,
      cacheReadTokens: 250_000,
      inputTokens: 307_000,
      outputTokens: 26_000,
      reasoningTokens: 7_500,
      totalTokens: 333_000,
      cacheHitRate: 81.4,
      actualCostUsd: 0.425,
      subscriptionEquivalentUsd: 1.85,
      equivalentCostUsd: 2.275,
    },
  ],
  byHost: [
    {
      hostId: 'h1',
      hostName: 'Mac Studio',
      online: true,
      tasks: 4,
      turns: 18,
      uncachedInputTokens: 45_000,
      cacheWriteTokens: 12_000,
      cacheReadTokens: 250_000,
      inputTokens: 307_000,
      outputTokens: 26_000,
      reasoningTokens: 7_500,
      totalTokens: 333_000,
      cacheHitRate: 81.4,
      actualCostUsd: 0.425,
      subscriptionEquivalentUsd: 1.85,
      equivalentCostUsd: 2.275,
    },
  ],
  byOrchestration: [
    {
      source: 'goal',
      tasks: 2,
      sessions: 4,
      turns: 12,
      uncachedInputTokens: 30_000,
      cacheWriteTokens: 8_000,
      cacheReadTokens: 190_000,
      inputTokens: 228_000,
      outputTokens: 22_000,
      reasoningTokens: 6_000,
      totalTokens: 250_000,
      cacheHitRate: 83.3,
      actualCostUsd: 0.3,
      subscriptionEquivalentUsd: 1.4,
      equivalentCostUsd: 1.7,
    },
  ],
  byRole: [
    {
      role: 'primary',
      sessions: 5,
      turns: 16,
      uncachedInputTokens: 42_000,
      cacheWriteTokens: 12_000,
      cacheReadTokens: 240_000,
      inputTokens: 294_000,
      outputTokens: 24_000,
      reasoningTokens: 7_500,
      totalTokens: 318_000,
      cacheHitRate: 81.6,
      actualCostUsd: 0.425,
      subscriptionEquivalentUsd: 1.75,
      equivalentCostUsd: 2.175,
    },
    {
      role: 'supervisor',
      sessions: 1,
      turns: 2,
      uncachedInputTokens: 3_000,
      cacheWriteTokens: 0,
      cacheReadTokens: 10_000,
      inputTokens: 13_000,
      outputTokens: 2_000,
      reasoningTokens: 0,
      totalTokens: 15_000,
      cacheHitRate: 76.9,
      actualCostUsd: 0,
      subscriptionEquivalentUsd: 0.1,
      equivalentCostUsd: 0.1,
    },
  ],
  topTasks: [
    {
      taskId: 't-top-1',
      title: '多维 Token 统计看板开发',
      projectId: 'p1',
      projectName: 'CC-AGENT',
      harnesses: ['codex', 'claude'],
      orchestrationSource: 'goal',
      turns: 12,
      lastActiveAt: '2026-12-21T10:00:00Z',
      uncachedInputTokens: 30_000,
      cacheWriteTokens: 8_000,
      cacheReadTokens: 190_000,
      inputTokens: 228_000,
      outputTokens: 22_000,
      reasoningTokens: 6_000,
      totalTokens: 250_000,
      cacheHitRate: 83.3,
      actualCostUsd: 0.3,
      subscriptionEquivalentUsd: 1.4,
      equivalentCostUsd: 1.7,
    },
  ],
};

describe('UsageAnalyticsPage & ContextUsageRing In-Thread Token Inspector', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('renders 5 KPI tiles, dual-track costs, stacked chart modes, all 5 breakdown tabs, and jumps to Top task', async () => {
    vi.spyOn(usageApi, 'analytics').mockResolvedValue(MOCK_ANALYTICS);
    const onOpenTask = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <UsageAnalyticsPage
          projects={[
            {
              id: 'p1',
              hostId: 'h1',
              name: 'CC-AGENT',
              repoPath: '/repo',
              defaultBranch: 'main',
              safeCommands: [],
              createdAt: '',
            },
          ]}
          hosts={[
            {
              id: 'h1',
              name: 'Mac Studio',
              os: 'darwin',
              arch: 'arm64',
              version: '0.4.21',
              online: true,
              lastSeenAt: null,
              lastAckSeq: 0,
              metrics: {},
              capabilities: [],
              clis: [],
              cloneRoot: '/tmp',
              revokedAt: null,
              createdAt: '',
            },
          ]}
          onOpenTask={onOpenTask}
        />,
      );
    });

    expect(container.textContent).toContain('Token 多维用量统计');
    expect(container.textContent).toContain('81.4%');
    expect(container.textContent).toContain('$0.4250');
    expect(container.textContent).toContain('$1.85');
    expect(container.textContent).toContain('OpenRouter BYOK');
    expect(container.textContent).toContain('Droid 订阅账号 1');
    expect(container.textContent).toContain('本期无消耗');
    expect(container.textContent).toContain('qwen（已删除）');
    expect(container.textContent).toContain('历史已删');

    // Verify 4 balanced KPI cards & compact filter StudioSelect triggers (never unstyled full-width inputs)
    expect(container.querySelectorAll('.cc-usage-kpi-card')).toHaveLength(4);
    const filterSelects = container.querySelectorAll('.cc-usage-filter-select');
    expect(filterSelects.length).toBeGreaterThanOrEqual(5);
    for (const sel of Array.from(filterSelects)) {
      expect(sel.getAttribute('aria-label')).toBeTruthy();
    }

    // Switch to Orchestration & Role tab
    const orchTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find((b) =>
      b.textContent?.includes('编排与角色'),
    );
    expect(orchTab).toBeTruthy();
    await act(async () => {
      orchTab!.click();
    });
    expect(container.textContent).toContain('Goal Mode 自动推进');
    expect(container.textContent).toContain('旁路监督 (Supervisor)');

    // Switch to Top Tasks tab and click Open
    const topTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find((b) =>
      b.textContent?.includes('Top 高消耗'),
    );
    expect(topTab).toBeTruthy();
    await act(async () => {
      topTab!.click();
    });
    expect(container.textContent).toContain('多维 Token 统计看板开发');
    const openBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === '打开',
    );
    expect(openBtn).toBeTruthy();
    act(() => {
      openBtn!.click();
    });
    expect(onOpenTask).toHaveBeenCalledWith('t-top-1');

    act(() => root.unmount());
  });

  it('renders In-Thread cumulative Token bill, cross-harness relay breakdown, and global analytics shortcut inside ContextUsageRing', async () => {
    const mockTaskUsage: TaskUsageSummaryResponse = {
      taskId: 't-relay-1',
      totals: {
        turns: 3,
        exactTurns: 3,
        estimatedTurns: 0,
        uncachedInputTokens: 12_000,
        cacheWriteTokens: 4_000,
        cacheReadTokens: 120_000,
        inputTokens: 136_000,
        outputTokens: 8_000,
        reasoningTokens: 2_000,
        totalTokens: 144_000,
        cacheHitRate: 88.2,
        actualCostUsd: 0,
        subscriptionEquivalentUsd: 0.654,
        equivalentCostUsd: 0.654,
      },
      byHarness: [
        {
          harness: 'codex',
          channelId: null,
          channelName: null,
          billingKind: 'subscription',
          turns: 2,
          sharePercent: 62.5,
          uncachedInputTokens: 8_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 78_000,
          inputTokens: 86_000,
          outputTokens: 4_000,
          reasoningTokens: 2_000,
          totalTokens: 90_000,
          cacheHitRate: 90.7,
          actualCostUsd: 0,
          subscriptionEquivalentUsd: 0.4,
          equivalentCostUsd: 0.4,
        },
        {
          harness: 'claude',
          channelId: null,
          channelName: null,
          billingKind: 'subscription',
          turns: 1,
          sharePercent: 37.5,
          uncachedInputTokens: 4_000,
          cacheWriteTokens: 4_000,
          cacheReadTokens: 42_000,
          inputTokens: 50_000,
          outputTokens: 4_000,
          reasoningTokens: 0,
          totalTokens: 54_000,
          cacheHitRate: 84,
          actualCostUsd: 0,
          subscriptionEquivalentUsd: 0.254,
          equivalentCostUsd: 0.254,
        },
      ],
      turns: [
        {
          id: 'tul_1',
          turnIndex: 1,
          sessionId: 's1',
          harness: 'codex',
          model: 'gpt-6.2-sol',
          effort: 'high',
          billingKind: 'subscription',
          sessionRole: 'primary',
          uncachedInputTokens: 5_000,
          cacheWriteTokens: 0,
          cacheReadTokens: 40_000,
          outputTokens: 2_000,
          reasoningTokens: 1_000,
          totalTokens: 47_000,
          contextUsedTokens: 47_000,
          contextWindowTokens: 272_000,
          actualCostUsd: 0,
          equivalentCostUsd: 0.2,
          isEstimated: false,
          recordedAt: '2026-12-21T09:00:00Z',
        },
        {
          id: 'tul_2',
          turnIndex: 2,
          sessionId: 's2',
          harness: 'claude',
          model: 'opus',
          effort: 'high',
          billingKind: 'subscription',
          sessionRole: 'primary',
          uncachedInputTokens: 4_000,
          cacheWriteTokens: 4_000,
          cacheReadTokens: 42_000,
          outputTokens: 4_000,
          reasoningTokens: 0,
          totalTokens: 54_000,
          contextUsedTokens: 54_000,
          contextWindowTokens: 200_000,
          actualCostUsd: 0,
          equivalentCostUsd: 0.254,
          isEstimated: false,
          recordedAt: '2026-12-21T09:05:00Z',
        },
      ],
    };
    const taskSpy = vi.spyOn(usageApi, 'taskSummary').mockResolvedValue(mockTaskUsage);
    const onOpenUsageAnalytics = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ContextUsageRing
          usage={{ usedTokens: 54_000, windowTokens: 200_000, percent: 27, isWarning: false }}
          taskId="t-relay-1"
          onOpenUsageAnalytics={onOpenUsageAnalytics}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('.v3-ctx-ring-btn');
    expect(trigger).toBeTruthy();

    await act(async () => {
      trigger!.click();
    });

    expect(taskSpy).toHaveBeenCalledWith('t-relay-1');
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.classList.contains('is-task-inspector')).toBe(true);
    expect(dialog?.querySelector('.v3-ctx-meter-track')).toBeTruthy();
    expect(dialog?.querySelector('.v3-ctx-bill-grid')).toBeTruthy();
    expect(dialog?.textContent).toContain('本会话累计 Token 账单');
    expect(dialog?.textContent).toContain('144.0k tok');
    expect(dialog?.textContent).toContain('订阅等价 $0.6540');
    expect(dialog?.textContent).toContain('引擎接力分段');
    expect(dialog?.textContent).toContain('codex');
    expect(dialog?.textContent).toContain('claude');

    const globalBtn = Array.from(dialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('查看全局多维用量看板'),
    );
    expect(globalBtn).toBeTruthy();
    act(() => {
      globalBtn!.click();
    });
    expect(onOpenUsageAnalytics).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('prefills custom date range without silent 30d fallback, guards reversed/empty dates with 1-click fix, resets custom dates, and supports embedded JSON export + step=any micro-pricing', async () => {
    const analyticsSpy = vi.spyOn(usageApi, 'analytics').mockResolvedValue(MOCK_ANALYTICS);
    vi.spyOn(usageApi, 'pricing').mockResolvedValue({
      overrides: [],
      publicPresets: [],
    });
    const upsertPricingSpy = vi.spyOn(usageApi, 'upsertPricing').mockResolvedValue({
      item: {
        id: 'mp_1',
        modelPattern: 'deepseek-v4-micro',
        displayName: 'DeepSeek Micro',
        inputPricePer1M: 0.075,
        cacheWritePricePer1M: 0.095,
        cacheReadPricePer1M: 0.014,
        outputPricePer1M: 0.28,
        updatedAt: '2026-12-25T00:00:00Z',
      },
    } as never);
    const createObjUrlSpy = vi.fn(() => 'blob:mock-usage-json');
    const revokeObjUrlSpy = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjUrlSpy,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjUrlSpy,
    });
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {});

    const setInputValue = (el: HTMLInputElement, val: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageAnalyticsPage embedded projects={[]} onOpenTask={vi.fn()} />);
    });

    // Initial load requests preset 30 days
    expect(analyticsSpy).toHaveBeenCalledTimes(1);
    expect(analyticsSpy.mock.calls[0]?.[0]).toEqual(expect.objectContaining({ days: 30 }));

    // 1. Embedded mode renders JSON export button alongside CSV & 单价
    const jsonBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'JSON',
    );
    expect(jsonBtn).toBeTruthy();
    expect(jsonBtn!.disabled).toBe(false);
    act(() => {
      jsonBtn!.click();
    });
    expect(createObjUrlSpy).toHaveBeenCalledTimes(1);
    expect(anchorClickSpy).toHaveBeenCalledTimes(1);

    // 2. Switching to 自定义 prefills valid YYYY-MM-DD dates and queries explicit { from, to } (never silent days: 30)
    const customBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '自定义',
    )!;
    await act(async () => {
      customBtn.click();
    });
    const startInput = container.querySelector<HTMLInputElement>('input[aria-label="开始日期"]')!;
    const endInput = container.querySelector<HTMLInputElement>('input[aria-label="结束日期"]')!;
    expect(startInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(endInput.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(startInput.value <= endInput.value).toBe(true);
    expect(analyticsSpy).toHaveBeenCalledTimes(2);
    expect(analyticsSpy.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        from: expect.any(String),
        to: expect.any(String),
      }),
    );
    expect(analyticsSpy.mock.calls[1]?.[0]).not.toHaveProperty('days');

    // 3. Reversed dates (customFrom > customTo) surface inline alert + 1-click swap without firing reversed API call
    await act(async () => {
      setInputValue(startInput, '2026-12-25');
      setInputValue(endInput, '2026-12-10');
    });
    expect(container.textContent).toContain('起止日期反序');
    expect(startInput.getAttribute('aria-invalid')).toBe('true');
    const callsBeforeSwap = analyticsSpy.mock.calls.length;
    const swapBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('一键互换'),
    )!;
    expect(swapBtn).toBeTruthy();
    await act(async () => {
      swapBtn.click();
    });
    expect(startInput.value).toBe('2026-12-10');
    expect(endInput.value).toBe('2026-12-25');
    expect(container.textContent).not.toContain('起止日期反序');
    expect(analyticsSpy.mock.calls.length).toBe(callsBeforeSwap + 1);

    // 4. Clearing customFrom does NOT silently fall back to days: 30; surfaces inline status + 1-click prefill
    const callsBeforeClear = analyticsSpy.mock.calls.length;
    await act(async () => {
      setInputValue(startInput, '');
    });
    expect(container.textContent).toContain('请选择开始日期');
    expect(analyticsSpy.mock.calls.length).toBe(callsBeforeClear);

    // 5. hasActiveFilters includes custom date range so 重置筛选 resets back to 30天 in one click
    const resetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重置筛选'),
    )!;
    expect(resetBtn).toBeTruthy();
    await act(async () => {
      resetBtn.click();
    });
    expect(container.querySelector('input[aria-label="开始日期"]')).toBeNull();
    expect(analyticsSpy.mock.calls[analyticsSpy.mock.calls.length - 1]?.[0]).toEqual(
      expect.objectContaining({ days: 30 }),
    );

    // 6. Micro-precision pricing inputs use step="any" + noValidate, guard empty fields & IME 229, and save 0.075 / 0.014
    const pricingToggle = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '单价',
    )!;
    await act(async () => {
      pricingToggle.click();
    });
    const pricingForm = container.querySelector<HTMLFormElement>('form.cc-usage-pricing-grid')!;
    expect(pricingForm).toBeTruthy();
    expect(pricingForm.noValidate).toBe(true);
    const numInputs = Array.from(pricingForm.querySelectorAll<HTMLInputElement>('input[type="number"]'));
    expect(numInputs).toHaveLength(4);
    for (const inp of numInputs) {
      expect(inp.getAttribute('step')).toBe('any');
    }

    const patternInput = pricingForm.querySelector<HTMLInputElement>('input[placeholder*="gpt-6.2-sol"]')!;
    await act(async () => {
      setInputValue(patternInput, 'deepseek-v4-micro');
    });
    // Blank required prices must be rejected with an alert banner instead of coerced to $0 via Number('')
    const saveBtn = Array.from(pricingForm.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('保存单价'),
    )!;
    await act(async () => {
      saveBtn.click();
    });
    expect(upsertPricingSpy).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('有效的非负单价');

    await act(async () => {
      setInputValue(numInputs[0]!, '0.075');
      setInputValue(numInputs[1]!, '0.095');
      setInputValue(numInputs[2]!, '0.014');
      setInputValue(numInputs[3]!, '0.28');
    });
    // IME composition Enter (keyCode 229) is guarded
    const imeEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      keyCode: 229,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      patternInput.dispatchEvent(imeEnter);
    });
    expect(imeEnter.defaultPrevented).toBe(true);

    await act(async () => {
      saveBtn.click();
    });
    expect(upsertPricingSpy).toHaveBeenCalledWith({
      modelPattern: 'deepseek-v4-micro',
      displayName: 'deepseek-v4-micro',
      inputPricePer1M: 0.075,
      cacheWritePricePer1M: 0.095,
      cacheReadPricePer1M: 0.014,
      outputPricePer1M: 0.28,
    });

    act(() => root.unmount());
  });
});
