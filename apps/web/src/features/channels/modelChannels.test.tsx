// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { modelChannelsApi, type ChannelProbeResult, type HostItem, type ModelChannelItem, type QuotaStateItem } from '../../lib/api';
import { selectChannelQuotaDisplay, selectHostQuotasByHarness } from '../../lib/quotaDisplay';
import { ModelPicker } from '../workbench/composer/ModelPicker';
import { describeChannelRouting, ModelChannelsPanel } from './ModelChannelsPanel';

const NOW_ISO = '2026-12-11T01:00:00.000Z';

const SAMPLE_HOST: HostItem = {
  id: 'hst_mac',
  name: 'MacStudio',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.0',
  capabilities: ['channels.custom', 'channels.bridge', 'channels.probe'],
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 10,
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
};

const SAMPLE_CHANNELS: ModelChannelItem[] = [
  {
    id: 'ch_openrouter',
    slug: 'openrouter',
    name: 'OpenRouter',
    enabled: true,
    wireProtocol: 'openai_chat_completions',
    carrierHarness: 'claude',
    authMode: 'bearer',
    baseUrl: 'https://openrouter.ai/api/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-o••••89ab',
    customHeaderKeys: ['X-Title'],
    models: [
      { id: 'deepseek/deepseek-r1', displayName: 'DeepSeek R1', isDefault: true },
      { id: 'anthropic/claude-sonnet-4', displayName: 'Claude Sonnet 4 (OR)' },
    ],
    slotMapping: {},
    budget: { period: 'monthly', maxCostUsd: 50, warnAtPercent: 80, autoSwitchOnExceed: true },
    maxOutputTokens: null,
    sortOrder: 0,
    lastProbedAt: NOW_ISO,
    lastProbeOk: true,
    lastProbeError: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    usageSummary: {
      period: 'monthly',
      sessions: 4,
      inputTokens: 40_000,
      outputTokens: 10_000,
      totalTokens: 50_000,
      estimatedCostUsd: 12.5,
      budgetUsedPercent: 25,
      status: 'normal',
    },
  },
  {
    id: 'ch_disabled',
    slug: 'disabled-relay',
    name: '停用测试渠道',
    enabled: false,
    wireProtocol: 'anthropic_messages',
    carrierHarness: 'claude',
    authMode: 'x_api_key',
    baseUrl: 'https://relay.example.com',
    hasApiKey: false,
    apiKeyMasked: '',
    customHeaderKeys: [],
    models: [{ id: 'claude-sonnet-4-6', isDefault: true }],
    slotMapping: {},
    budget: {},
    maxOutputTokens: null,
    sortOrder: 1,
    lastProbedAt: null,
    lastProbeOk: null,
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
  },
];

describe('Custom Model Channels Web UI & Quota Isolation', () => {
  const origInnerWidth = window.innerWidth;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1440,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('lists enabled custom channels as independent rail entries in ModelPicker, emits channelId on selection, and opens channel settings', () => {
    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const onOpenChannelSettings = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={SAMPLE_HOST}
          modelCatalogs={[]}
          modelChannels={SAMPLE_CHANNELS}
          effectiveHarness="claude"
          effectiveChannelId={null}
          effectiveModel="claude-opus-4-6"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onOpenChannelSettings={onOpenChannelSettings}
          onSelectModel={onSelectModel}
        />,
      );
    });

    const railTabs = Array.from(container.querySelectorAll('.v3-model-rail-btn')) as HTMLButtonElement[];
    const tabLabels = railTabs.map((b) => b.querySelector('.v3-model-rail-name')?.textContent?.trim());
    // Disabled channel is excluded from ModelPicker rail; enabled OpenRouter appears alongside built-ins
    expect(tabLabels).toEqual(['Codex', 'Claude', 'Droid', 'Antigravity', 'DSH', 'OpenRouter']);

    // Click OpenRouter in left rail and select DeepSeek R1
    const openRouterTab = railTabs.find((b) => b.textContent?.includes('OpenRouter'))!;
    act(() => {
      openRouterTab.click();
    });

    const rows = Array.from(container.querySelectorAll('.v3-model-row')) as HTMLButtonElement[];
    expect(rows.some((r) => r.textContent?.includes('DeepSeek R1'))).toBe(true);

    act(() => {
      rows[0]!.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith(
      'claude',
      'deepseek/deepseek-r1',
      'high',
      'ch_openrouter',
    );

    // Re-render with effectiveChannelId active and verify trigger label shows channel name
    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={SAMPLE_HOST}
          modelCatalogs={[]}
          modelChannels={SAMPLE_CHANNELS}
          effectiveHarness="claude"
          effectiveChannelId="ch_openrouter"
          effectiveModel="deepseek/deepseek-r1"
          effectiveEffort="high"
          pendingCrossHarness={true}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onOpenChannelSettings={onOpenChannelSettings}
          onSelectModel={onSelectModel}
        />,
      );
    });

    const triggerText = container.querySelector('.v3-model-trigger-text')?.textContent;
    expect(triggerText).toBe('OpenRouter · deepseek/deepseek-r1');

    const addChannelBtn = container.querySelector('.v3-model-rail-add-btn') as HTMLButtonElement;
    expect(addChannelBtn).not.toBeNull();
    act(() => {
      addChannelBtn.click();
    });
    expect(onOpenChannelSettings).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });

  it('isolates channel:<id> quota states from built-in harness quotas while resolving channel quota displays', () => {
    const quotas: QuotaStateItem[] = [
      {
        id: 'q_builtin_claude',
        hostId: 'hst_mac',
        harness: 'claude',
        modelKey: 'claude-opus-4-6',
        usedPercent: 20,
        status: 'normal',
        resetAt: null,
        source: 'active_push',
        updatedAt: NOW_ISO,
      },
      {
        id: 'q_channel_exhausted',
        hostId: 'hst_mac',
        harness: 'claude',
        modelKey: 'channel:ch_openrouter',
        usedPercent: 100,
        status: 'exhausted',
        resetAt: null,
        source: 'soft_budget',
        updatedAt: NOW_ISO,
      },
    ];

    const hostHarnessQuotas = selectHostQuotasByHarness(quotas, 'hst_mac');
    expect(hostHarnessQuotas).toHaveLength(1);
    expect(hostHarnessQuotas[0]?.quota.id).toBe('q_builtin_claude');
    expect(hostHarnessQuotas[0]?.exhausted).toBe(false);
    expect(hostHarnessQuotas[0]?.remainingPct).toBe(80);

    const chDisp = selectChannelQuotaDisplay(quotas, 'ch_openrouter', 'hst_mac');
    expect(chDisp?.exhausted).toBe(true);
    expect(chDisp?.sourceLabel).toBe('渠道软预算监控');
  });

  it('renders ModelChannelsPanel cards with masked credentials, accurate bridge indicators, preset quick-fill, and two-step delete confirmation', () => {
    expect(describeChannelRouting('auto', 'claude', 'bearer', false).bridged).toBe(false);
    expect(describeChannelRouting('auto', 'codex', 'bearer', false).bridged).toBe(false);
    expect(describeChannelRouting('auto', 'dsh', 'bearer', false).bridged).toBe(true);
    expect(describeChannelRouting('anthropic_messages', 'claude', 'x_api_key', false).bridged).toBe(false);
    expect(describeChannelRouting('openai_chat_completions', 'claude', 'bearer', false).bridged).toBe(true);
    expect(describeChannelRouting('openai_responses', 'codex', 'bearer', false).bridged).toBe(false);
    expect(describeChannelRouting('openai_chat_completions', 'codex', 'bearer', false).bridged).toBe(true);

    const onChanged = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelChannelsPanel
          hosts={[SAMPLE_HOST]}
          channels={SAMPLE_CHANNELS}
          onChanged={onChanged}
        />,
      );
    });

    expect(container.textContent).toContain('OpenRouter');
    expect(container.textContent).toContain('sk-o••••89ab');
    expect(container.textContent).toContain('宿主机本地协议桥接');

    // Two-step arm-then-confirm on delete button
    const card = container.querySelector('[data-testid="channel-card-openrouter"]')!;
    const deleteBtn = Array.from(card.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '删除',
    )!;
    act(() => {
      deleteBtn.click();
    });
    expect(deleteBtn.textContent?.trim()).toBe('确认删除？');

    // Open create form and apply GLM preset
    const addBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加自定义渠道'),
    )!;
    act(() => {
      addBtn.click();
    });
    const glmPresetBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-channel-preset-chips button'),
    ).find((b) => b.textContent?.includes('GLM Coding Plan'))!;
    act(() => {
      glmPresetBtn.click();
    });

    const inputs = Array.from(container.querySelectorAll('form input')) as HTMLInputElement[];
    expect(inputs.some((i) => i.value === 'https://open.bigmodel.cn/api/anthropic')).toBe(true);
    expect(container.textContent).toContain('glm-4.7');

    act(() => {
      root.unmount();
    });
  });

  it('survives legacy null discoveredModels from host 502 probe without crashing or navigating and wraps long probe errors', async () => {
    const longCfError =
      'HTTP 502: {"type":"https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-5xx-errors/error-502/","title":"Error 502","error_name":"origin_bad_gateway"}';
    const probeSpy = vi.spyOn(modelChannelsApi, 'probe').mockResolvedValue({
      ok: false,
      latencyMs: 145,
      discoveredModels: null as unknown as ChannelProbeResult['discoveredModels'],
      error: longCfError,
      executedVia: 'host:hst_mac',
    });
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    const failedChannel: ModelChannelItem = {
      ...SAMPLE_CHANNELS[0]!,
      lastProbeOk: false,
      lastProbeError: longCfError,
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelChannelsPanel
          hosts={[SAMPLE_HOST]}
          channels={[failedChannel]}
          onChanged={vi.fn()}
        />,
      );
    });

    // Existing card renders long error inside overflow-safe .v3-channel-probe-error
    const cardErr = container.querySelector('.v3-channel-card .v3-channel-probe-error');
    expect(cardErr?.textContent).toContain('cloudflare-5xx-errors/error-502');

    // Open Add Channel form, apply preset so Base URL is populated, and click probe button
    const addBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加自定义渠道'),
    )!;
    act(() => addBtn.click());

    const presetBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-channel-preset-chips button'),
    ).find((b) => b.textContent?.includes('Anthropic'))!;
    act(() => presetBtn.click());

    const probeBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('测试连接 & 拉取 /models'),
    )!;
    await act(async () => {
      probeBtn.click();
      await Promise.resolve();
    });

    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(backSpy).not.toHaveBeenCalled();
    const formErr = container.querySelector('.v3-channel-form-card .v3-channel-probe-error');
    expect(formErr?.textContent).toContain('探测失败（host:hst_mac）');
    expect(formErr?.textContent).toContain('origin_bad_gateway');

    act(() => {
      root.unmount();
    });
    vi.restoreAllMocks();
  });

  it('maps channel probe, toggle, save, and delete failures through formatUiError friendly Chinese guidance', async () => {
    const probeSpy = vi.spyOn(modelChannelsApi, 'probe').mockResolvedValue({
      ok: false,
      latencyMs: 88,
      discoveredModels: [],
      error: 'Host offline',
      executedVia: 'host:hst_mac',
    });
    const updateSpy = vi.spyOn(modelChannelsApi, 'update').mockRejectedValue(new Error('Internal Server Error'));
    const createSpy = vi.spyOn(modelChannelsApi, 'create').mockRejectedValue(new Error('raw backend failure'));
    const removeSpy = vi.spyOn(modelChannelsApi, 'remove').mockRejectedValue(new Error('delete exploded'));

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelChannelsPanel
          hosts={[SAMPLE_HOST]}
          channels={[...SAMPLE_CHANNELS]}
          onChanged={vi.fn(async () => {})}
        />,
      );
    });

    const errorText = () => container.querySelector('.cc-banner-error')?.textContent ?? '';
    const openRouterCard = () => container.querySelector('[data-testid="channel-card-openrouter"]')!;

    // 1. Quick probe rejected by host response -> friendly localized cause instead of raw res.error.
    const probeBtn = Array.from(openRouterCard().querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('测试连通'),
    )!;
    await act(async () => {
      probeBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(probeSpy).toHaveBeenCalled();
    expect(errorText()).toContain('渠道「OpenRouter」探测未通过');
    expect(errorText()).toContain('离线');
    expect(errorText()).not.toContain('Host offline');

    // 2. Toggle failure -> friendly fallback rather than raw Error.message.
    const toggleBtn = Array.from(openRouterCard().querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('停用'),
    )!;
    await act(async () => {
      toggleBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(updateSpy).toHaveBeenCalled();
    expect(errorText()).toContain('更新渠道「OpenRouter」状态失败');
    expect(errorText()).toContain('请稍后重试');
    expect(errorText()).not.toContain('Internal Server Error');

    // 3. Delete failure -> friendly localized guidance.
    const deleteBtn = Array.from(openRouterCard().querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '删除',
    )!;
    act(() => {
      deleteBtn.click();
    });
    expect(deleteBtn.textContent?.trim()).toBe('确认删除？');
    await act(async () => {
      deleteBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(removeSpy).toHaveBeenCalled();
    expect(errorText()).toContain('删除渠道「OpenRouter」失败');
    expect(errorText()).toContain('请确认宿主机在线与权限后重试');
    expect(errorText()).not.toContain('delete exploded');

    // 4. Save failure -> friendly fallback with recovery guidance.
    const addBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('+ 添加自定义渠道'),
    )!;
    act(() => {
      addBtn.click();
    });
    const ollamaPreset = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-channel-preset-chips button'),
    ).find((b) => b.textContent?.includes('本地 Ollama'))!;
    act(() => {
      ollamaPreset.click();
    });
    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('创建并启用渠道'),
    )!;
    await act(async () => {
      submitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(createSpy).toHaveBeenCalled();
    expect(errorText()).toContain('保存模型渠道失败');
    expect(errorText()).toContain('请检查必填项与网络连接后重试');
    expect(errorText()).not.toContain('raw backend failure');

    act(() => root.unmount());
  });

  it('renders Factory Droid subscription account dual-pool quotas in ModelChannelsPanel and ModelPicker', () => {
    const droidAcc1: ModelChannelItem = {
      id: 'ch_droid_acc1',
      slug: 'droid-acc-1',
      name: 'Droid 订阅账号 1',
      enabled: true,
      wireProtocol: 'factory_subscription',
      carrierHarness: 'droid',
      authMode: 'bearer',
      baseUrl: 'https://api.factory.ai',
      hasApiKey: true,
      apiKeyMasked: 'fk-a••••1111',
      customHeaderKeys: [],
      models: [
        { id: 'claude-opus-5-5', displayName: 'Opus 5.5', isDefault: true },
        { id: 'deepseek-v4.1-flash-1017', displayName: 'DeepSeek V4.1 Flash 1017 (Droid Core)' },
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
        sessions: 2,
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        estimatedCostUsd: 0,
        budgetUsedPercent: null,
        status: 'warning',
        factoryPools: {
          accountEmail: 'acc1@example.com',
          sampledAt: NOW_ISO,
          standard: {
            fiveHourUsedPct: 100,
            fiveHourResetAt: '2099-01-01T00:00:00Z',
            weeklyUsedPct: 40,
            weeklyResetAt: '2099-01-07T00:00:00Z',
            monthlyUsedPct: 15,
            monthlyResetAt: '2099-01-31T00:00:00Z',
            effectiveUsedPct: 100,
            effectiveRemainingPct: 0,
            exhausted: true,
            warning: false,
            primaryResetAt: '2099-01-01T00:00:00Z',
          },
          core: {
            fiveHourUsedPct: 0,
            fiveHourResetAt: null,
            weeklyUsedPct: 0,
            weeklyResetAt: null,
            monthlyUsedPct: 0,
            monthlyResetAt: null,
            effectiveUsedPct: 0,
            effectiveRemainingPct: 100,
            exhausted: false,
            warning: false,
            primaryResetAt: null,
          },
        },
      },
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ModelChannelsPanel
          hosts={[SAMPLE_HOST]}
          channels={[droidAcc1]}
          onChanged={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Standard 池 (Claude/GPT)');
    expect(container.textContent).toContain('Droid Core 池 (DeepSeek/Qwen)');
    expect(container.textContent).toContain('acc1@example.com');
    expect(container.textContent).toContain('v0.4.15+');

    const quickAddBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('+ 添加 Droid 订阅账号'),
    )!;
    act(() => quickAddBtn.click());
    expect(container.textContent).toContain('Factory API Key (fk-...)');
    expect(container.textContent).toContain('验证 fk-... 密钥 & 同步双池配额');

    // Render ModelPicker on a Droid task browsing Droid Subscription Account 1
    act(() => {
      root.render(
        <ModelPicker
          open
          onOpenChange={vi.fn()}
          composerMode="task"
          activeHost={SAMPLE_HOST}
          modelCatalogs={[]}
          modelChannels={[droidAcc1]}
          quotas={[]}
          effectiveHarness="droid"
          effectiveChannelId={droidAcc1.id}
          effectiveModel="deepseek-v4.1-flash-1017"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('Core 100%');
    expect(container.textContent).toContain('Standard（Claude/GPT）');
    expect(container.textContent).toContain('Droid Core（DeepSeek/Qwen）');
    expect(container.textContent).toContain('免 Handoff 原线程无损续接');

    act(() => {
      root.unmount();
    });
  });
});
