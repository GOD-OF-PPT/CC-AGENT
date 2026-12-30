// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clampEffortForModel, ModelRefreshScopeContext } from '../../../lib/modelCatalog';
import { ModelPicker } from './ModelPicker';

describe('ModelPicker cross-harness selection in external Codex sessions', () => {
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
  });

  it('displays all harnesses (Codex, Claude, Droid, Antigravity) and lets external Codex sessions switch to another harness model', () => {
    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const now = new Date().toISOString();
    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="external"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [
              { kind: 'codex', installed: true, version: '1.0.0' },
              { kind: 'claude', installed: true, version: '2.0.0' },
              { kind: 'droid', installed: true, version: '0.9.0' },
              { kind: 'antigravity', installed: false },
            ],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[
            {
              hostId: 'h1',
              harness: 'codex',
              installed: true,
              models: [
                {
                  id: 'gpt-5.4-codex',
                  displayName: 'gpt-5.4-codex',
                  efforts: ['medium', 'high'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
              ],
              defaultModel: 'gpt-5.4-codex',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
            {
              hostId: 'h1',
              harness: 'claude',
              installed: true,
              models: [
                {
                  id: 'claude-opus-4-6',
                  displayName: 'Claude Opus 4.6',
                  efforts: ['medium', 'high'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
              ],
              defaultModel: 'claude-opus-4-6',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
            {
              hostId: 'h1',
              harness: 'droid',
              installed: true,
              models: [
                {
                  id: 'claude-sonnet-4-6',
                  displayName: 'Droid Sonnet 4.6',
                  efforts: ['medium', 'high'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
              ],
              defaultModel: 'claude-sonnet-4-6',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
          ]}
          quotas={[
            {
              id: 'codex-quota',
              hostId: 'h1',
              harness: 'codex',
              modelKey: 'default',
              usedPercent: 89,
              status: 'warning',
              resetAt: null,
              source: 'rpc',
              updatedAt: now,
            },
          ]}
          modelChannels={[
            {
              id: 'relay',
              slug: 'design-relay',
              name: '自定义渠道 例程验证',
              enabled: true,
              wireProtocol: 'openai_responses',
              carrierHarness: 'codex',
              authMode: 'none',
              baseUrl: 'https://fixture.invalid',
              hasApiKey: false,
              apiKeyMasked: '',
              customHeaderKeys: [],
              models: [],
              slotMapping: {},
              budget: {},
              maxOutputTokens: null,
              sortOrder: 0,
              lastProbedAt: null,
              lastProbeOk: null,
              lastProbeError: null,
              createdAt: now,
              updatedAt: now,
              usageSummary: {
                period: 'total',
                sessions: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalTokens: 0,
                estimatedCostUsd: 0,
                budgetUsedPercent: null,
                status: 'normal',
              },
            },
          ]}
          effectiveHarness="codex"
          effectiveModel="gpt-5.4-codex"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={onSelectModel}
        />,
      );
    });

    const railTabs = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-model-engine-tabs [role=tab]'));
    const tabLabels = railTabs.map((b) => b.querySelector('.v3-model-rail-name')?.textContent?.trim());
    expect(tabLabels).toEqual(['Codex', 'Claude', 'Droid', 'Antigravity', 'DSH']);

    const customTab = container.querySelector<HTMLButtonElement>('.v3-model-channel-tabs [role=tab]')!;
    expect(customTab.textContent).toContain('自定义渠道 例程验证');
    expect(railTabs[0]?.textContent).toBe('Codex');
    expect(railTabs[0]?.getAttribute('aria-description')).toContain('11%');
    expect(container.querySelector('.v3-model-meta')?.textContent).toContain('11%');
    const tablist = container.querySelector('[role="tablist"]')!;
    expect(tablist.getAttribute('aria-orientation')).toBe('horizontal');
    const press = (target: HTMLElement, key: string, isComposing = false) => {
      act(() => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing }));
      });
    };
    // Home and End still traverse both rows as a single set of sources.
    press(railTabs[0]!, 'End');
    expect(document.activeElement).toBe(customTab);
    expect(customTab.getAttribute('aria-selected')).toBe('true');
    press(customTab, 'Home');
    expect(document.activeElement).toBe(railTabs[0]);

    const search = container.querySelector('input')!;
    press(search, 'Enter', true);
    press(railTabs[0]!, 'ArrowRight', true);
    expect(railTabs[0]!.getAttribute('aria-selected')).toBe('true');
    press(railTabs[0]!, 'ArrowRight');
    expect(document.activeElement).toBe(railTabs[1]);
    expect(railTabs[1]!.getAttribute('aria-selected')).toBe('true');
    expect(onSelectModel).not.toHaveBeenCalled();

    // Browsing a tab only changes the displayed catalog. Picking a row commits the change.
    const rows = Array.from(container.querySelectorAll('.v3-model-row')) as HTMLButtonElement[];
    expect(rows.some((r) => r.textContent?.includes('Claude Opus 4.6'))).toBe(true);

    act(() => {
      rows[0]!.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('claude', 'claude-opus-4-6', 'high');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    act(() => {
      root.unmount();
    });
  });

  it('renders inline Effort selector inside ModelPicker and applies chosen effort for Droid models', () => {
    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const onChangeEffort = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const now = new Date().toISOString();
    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'WinHost',
            os: 'windows',
            arch: 'amd64',
            version: '0.4.10',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [
              { kind: 'codex', installed: true, version: '0.162.1' },
              { kind: 'droid', installed: true, version: '0.228.0' },
            ],
            cloneRoot: 'E:\\githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[
            {
              hostId: 'h1',
              harness: 'codex',
              installed: true,
              models: [
                {
                  id: 'gpt-6.2-sol',
                  displayName: 'GPT-6.2 Sol',
                  efforts: ['low', 'medium', 'high', 'xhigh'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
                {
                  id: 'gpt-6.1-sol',
                  displayName: 'GPT-6.1 Sol',
                  efforts: ['low', 'medium'],
                  defaultEffort: 'medium',
                },
              ],
              defaultModel: 'gpt-6.2-sol',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
            {
              hostId: 'h1',
              harness: 'droid',
              installed: true,
              models: [
                {
                  id: 'gpt-6.2-sol',
                  displayName: 'GPT-6.2 Sol',
                  efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
              ],
              defaultModel: 'gpt-6.2-sol',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
          ]}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={onSelectModel}
          onChangeEffort={onChangeEffort}
        />,
      );
    });

    // 1. Highlighting another row (e.g. pointer hover / ArrowDown on the way to Effort bar)
    //    must keep Effort anchored to the active model and update effort immediately on click.
    const searchInput = container.querySelector('.v3-model-search-input') as HTMLInputElement;
    act(() => {
      searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    const codexPills = Array.from(container.querySelectorAll('.v3-model-effort-pill')) as HTMLButtonElement[];
    expect(codexPills.map((p) => p.textContent?.trim())).toEqual(['Low', 'Med', 'High', 'XHigh']);
    act(() => {
      codexPills.find((p) => p.textContent?.trim() === 'XHigh')!.click();
    });
    const group = container.querySelector('[role="radiogroup"]')!;
    const current = group.querySelector<HTMLButtonElement>('[aria-checked="true"]')!;
    expect(current.textContent).toBe('XHigh');
    expect(current.tabIndex).toBe(0);
    act(() => {
      current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    });
    expect(document.activeElement).toBe(codexPills[0]);
    expect(onChangeEffort).toHaveBeenLastCalledWith('low');
    expect(onSelectModel).not.toHaveBeenCalled();
    act(() => {
      codexPills[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    });
    expect(document.activeElement).toBe(current);
    expect(onChangeEffort).toHaveBeenLastCalledWith('xhigh');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);

    // 2. Switch rail to Droid, pick Max effort, then click GPT-6.2 Sol -> passes 'max'
    const droidTab = Array.from(container.querySelectorAll('.v3-model-rail-btn')).find((b) =>
      b.textContent?.includes('Droid'),
    ) as HTMLButtonElement;
    act(() => {
      droidTab.click();
    });
    const droidPills = Array.from(container.querySelectorAll('.v3-model-effort-pill')) as HTMLButtonElement[];
    expect(droidPills.map((p) => p.textContent?.trim())).toEqual(['Off', 'Low', 'Med', 'High', 'XHigh', 'Max']);
    act(() => {
      droidPills.find((p) => p.textContent?.trim() === 'Max')!.click();
    });

    const droidRow = container.querySelector('.v3-model-row') as HTMLButtonElement;
    act(() => {
      droidRow.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('droid', 'gpt-6.2-sol', 'max');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    act(() => {
      root.unmount();
    });
  });

  it('clamps cross-harness effort semantically (xhigh -> max) and exposes the shared clamp helper', () => {
    expect(clampEffortForModel('xhigh', ['low', 'medium', 'high', 'max'], 'high')).toBe('max');
    expect(clampEffortForModel('none', ['low', 'medium', 'high'], 'high')).toBe('low');
    expect(clampEffortForModel('none', ['off', 'low', 'high'], 'high')).toBe('off');
    expect(clampEffortForModel('off', ['none', 'low', 'high'], 'high')).toBe('none');
    expect(clampEffortForModel('minimal', ['low', 'medium', 'high'], 'high')).toBe('low');

    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const now = new Date().toISOString();

    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [
              { kind: 'codex', installed: true, version: '1.0.0' },
              { kind: 'claude', installed: true, version: '2.0.0' },
            ],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[
            {
              hostId: 'h1',
              harness: 'codex',
              installed: true,
              models: [
                {
                  id: 'gpt-6.2-sol',
                  displayName: 'GPT-6.2 Sol',
                  efforts: ['low', 'medium', 'high', 'xhigh'],
                  defaultEffort: 'xhigh',
                  isDefault: true,
                },
              ],
              defaultModel: 'gpt-6.2-sol',
              defaultEffort: 'xhigh',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
            {
              hostId: 'h1',
              harness: 'claude',
              installed: true,
              models: [
                {
                  id: 'claude-opus-4-6',
                  displayName: 'Claude Opus 4.6',
                  efforts: ['low', 'medium', 'high', 'max'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
              ],
              defaultModel: 'claude-opus-4-6',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
          ]}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="xhigh"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={onSelectModel}
        />,
      );
    });

    const claudeTab = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Claude'),
    )!;
    act(() => {
      claudeTab.click();
    });
    const row = container.querySelector<HTMLButtonElement>('.v3-model-row')!;
    act(() => {
      row.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('claude', 'claude-opus-4-6', 'max');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    act(() => root.unmount());
  });

  it('selects a custom model ID directly by Enter or row click without rewriting the user value', () => {
    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const now = new Date().toISOString();
    const customId = 'DeepSeek-V4.1-Flash-2099';

    const renderPicker = () =>
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[
            {
              hostId: 'h1',
              harness: 'codex',
              installed: true,
              models: [
                {
                  id: 'gpt-6.2-sol',
                  displayName: 'GPT-6.2 Sol',
                  efforts: ['low', 'medium', 'high', 'xhigh'],
                  defaultEffort: 'xhigh',
                  isDefault: true,
                },
              ],
              defaultModel: 'gpt-6.2-sol',
              defaultEffort: 'xhigh',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
          ]}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="xhigh"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={onSelectModel}
        />,
      );

    const typeQuery = (value: string) => {
      const input = container.querySelector<HTMLInputElement>('.v3-model-search-input')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      return input;
    };

    act(() => {
      renderPicker();
    });

    // Enter on an unknown model ID selects the exact custom ID with clamped effort.
    const searchInput = typeQuery(customId);
    expect(container.querySelector('.v3-model-row-custom')?.textContent).toContain(customId);
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(onSelectModel).toHaveBeenCalledWith('codex', customId, 'high');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Clicking the custom row also selects it directly.
    onSelectModel.mockClear();
    act(() => {
      renderPicker();
    });
    typeQuery(customId);
    const customRow = container.querySelector<HTMLButtonElement>('.v3-model-row-custom')!;
    act(() => {
      customRow.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('codex', customId, 'high');

    act(() => root.unmount());
  });

  it('offers a one-click healthy backup from the exhausted quota strip', () => {
    const onOpenChange = vi.fn();
    const onSelectModel = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const now = new Date().toISOString();

    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [
              { kind: 'codex', installed: true, version: '1.0.0' },
              { kind: 'claude', installed: true, version: '2.0.0' },
            ],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[
            {
              hostId: 'h1',
              harness: 'codex',
              installed: true,
              models: [
                {
                  id: 'gpt-6.2-sol',
                  displayName: 'GPT-6.2 Sol',
                  efforts: ['low', 'medium', 'high', 'xhigh'],
                  defaultEffort: 'xhigh',
                  isDefault: true,
                },
              ],
              defaultModel: 'gpt-6.2-sol',
              defaultEffort: 'xhigh',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
            {
              hostId: 'h1',
              harness: 'claude',
              installed: true,
              models: [
                {
                  id: 'claude-opus-4-6',
                  displayName: 'Claude Opus 4.6',
                  efforts: ['low', 'medium', 'high', 'max'],
                  defaultEffort: 'high',
                  isDefault: true,
                },
              ],
              defaultModel: 'claude-opus-4-6',
              defaultEffort: 'high',
              source: 'live_rpc',
              probedAt: now,
              updatedAt: now,
            },
          ]}
          quotas={[
            {
              id: 'q_codex',
              hostId: 'h1',
              harness: 'codex',
              modelKey: 'gpt-6.2-sol',
              usedPercent: 100,
              status: 'exhausted',
              resetAt: null,
              source: 'active_push',
              updatedAt: now,
            },
            {
              id: 'q_claude',
              hostId: 'h1',
              harness: 'claude',
              modelKey: 'claude-opus-4-6',
              usedPercent: 12,
              status: 'normal',
              resetAt: null,
              source: 'active_push',
              updatedAt: now,
            },
          ]}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="xhigh"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={onSelectModel}
        />,
      );
    });

    expect(container.textContent).toContain('已耗尽');
    const backupBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('切换至 Claude'),
    )!;
    expect(backupBtn).toBeTruthy();
    act(() => {
      backupBtn.click();
    });
    expect(onSelectModel).toHaveBeenCalledWith('claude', 'claude-opus-4-6', 'max');
    expect(onOpenChange).toHaveBeenCalledWith(false);

    act(() => root.unmount());
  });

  it('yields Escape to higher-priority overlays and isolates loading state per harness target', () => {
    const onOpenChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const now = new Date().toISOString();

    // 1. Esc yields while JumpPalette is stacked above the picker.
    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [
              { kind: 'codex', installed: true, version: '1.0.0' },
              { kind: 'claude', installed: true, version: '2.0.0' },
            ],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[]}
          modelsRefreshing={true}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain('正在同步 Codex 模型目录…');
    expect(container.textContent).not.toContain('未安装 CLI 或尚未同步目录');

    const jumpOverlay = document.createElement('div');
    jumpOverlay.className = 'v3-jump-backdrop';
    document.body.appendChild(jumpOverlay);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onOpenChange).not.toHaveBeenCalled();
    jumpOverlay.remove();
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // 2. Refreshing Codex keeps Claude's tab/refresh controls enabled and non-spinning.
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1440 });
    act(() => {
      root.render(
        <ModelRefreshScopeContext.Provider value={[{ hostId: 'h1', harness: 'codex' }]}>
          <ModelPicker
            open={true}
            onOpenChange={vi.fn()}
            composerMode="task"
            activeHost={{
              id: 'h1',
              name: 'MacStudio',
              os: 'darwin',
              arch: 'arm64',
              version: '0.7.0',
              online: true,
              lastSeenAt: now,
              lastAckSeq: 1,
              metrics: {},
              clis: [
                { kind: 'codex', installed: true, version: '1.0.0' },
                { kind: 'claude', installed: true, version: '2.0.0' },
              ],
              cloneRoot: '~/githome',
              revokedAt: null,
              createdAt: now,
            }}
            modelCatalogs={[
              {
                hostId: 'h1',
                harness: 'claude',
                installed: true,
                models: [
                  {
                    id: 'claude-opus-4-6',
                    displayName: 'Claude Opus 4.6',
                    efforts: ['low', 'medium', 'high', 'max'],
                    defaultEffort: 'high',
                    isDefault: true,
                  },
                ],
                defaultModel: 'claude-opus-4-6',
                defaultEffort: 'high',
                source: 'live_rpc',
                probedAt: now,
                updatedAt: now,
              },
            ]}
            modelsRefreshing={true}
            onRefreshModels={vi.fn(async () => {})}
            effectiveHarness="codex"
            effectiveModel="gpt-6.2-sol"
            effectiveEffort="high"
            pendingCrossHarness={false}
            parallelChoices={[]}
            onChangeParallelChoices={vi.fn()}
            onSelectModel={vi.fn()}
          />
        </ModelRefreshScopeContext.Provider>,
      );
    });
    expect(container.textContent).toContain('正在同步 Codex 模型目录…');
    const codexRefresh = container.querySelector<HTMLButtonElement>(
      '.v3-model-search-bar button[aria-label="刷新实时模型列表"]',
    )!;
    expect(codexRefresh.disabled).toBe(true);
    expect(codexRefresh.querySelector('svg')?.classList.contains('v3-spin-icon')).toBe(true);

    const claudeTab = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-model-rail-btn')).find(
      (b) => b.textContent?.includes('Claude'),
    )!;
    act(() => {
      claudeTab.click();
    });
    const claudeRefresh = container.querySelector<HTMLButtonElement>(
      '.v3-model-search-bar button[aria-label="刷新实时模型列表"]',
    )!;
    expect(claudeRefresh.disabled).toBe(false);
    expect(claudeRefresh.querySelector('svg')?.classList.contains('v3-spin-icon')).toBe(false);
    expect(container.querySelector('.v3-model-row')?.textContent).toContain('Claude Opus 4.6');

    act(() => root.unmount());
  });

  it('renders persistent inline probe/refresh errors with close and in-place retry recovery', async () => {
    const onOpenChange = vi.fn();
    const onRefreshModels = vi
      .fn()
      .mockRejectedValueOnce(new Error('Host offline'))
      .mockResolvedValueOnce(undefined);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const now = new Date().toISOString();

    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[]}
          onRefreshModels={onRefreshModels}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={vi.fn()}
        />,
      );
    });

    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '.v3-model-search-bar button[aria-label="刷新实时模型列表"]',
    )!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRefreshModels).toHaveBeenCalledWith('h1', 'codex');
    const alert = () => container.querySelector<HTMLElement>('[role="alert"]');
    expect(alert()?.textContent).toContain('目标宿主机当前离线');
    expect(alert()?.textContent).toContain('重试');

    const retryBtn = Array.from(alert()!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('重试'),
    )!;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onRefreshModels).toHaveBeenCalledTimes(2);
    expect(alert()).toBeNull();
    act(() => root.unmount());

    // Probe channel failure surfaces persistent inline error and its close button dismisses it.
    const probeContainer = document.createElement('div');
    document.body.appendChild(probeContainer);
    const probeRoot = createRoot(probeContainer);
    const probeAlert = () => probeContainer.querySelector<HTMLElement>('[role="alert"]');
    const channel = {
      id: 'ch_1',
      slug: 'relay',
      name: 'Relay',
      enabled: true,
      wireProtocol: 'openai_chat_completions' as const,
      carrierHarness: 'claude' as const,
      authMode: 'bearer' as const,
      baseUrl: 'https://relay.example.com/v1',
      hasApiKey: true,
      apiKeyMasked: 'sk-••••',
      customHeaderKeys: [],
      models: [{ id: 'relay-model', displayName: 'Relay Model', isDefault: true }],
      slotMapping: {},
      budget: {},
      maxOutputTokens: null,
      sortOrder: 0,
      lastProbedAt: null,
      lastProbeOk: null,
      lastProbeError: null,
      createdAt: now,
      updatedAt: now,
      usageSummary: {
        period: 'monthly' as const,
        sessions: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        budgetUsedPercent: null,
        status: 'normal' as const,
      },
    };
    const onProbeChannelModels = vi
      .fn()
      .mockRejectedValueOnce(new Error('probe rejected'))
      .mockResolvedValueOnce(undefined);
    act(() => {
      probeRoot.render(
        <ModelPicker
          open={true}
          onOpenChange={onOpenChange}
          composerMode="task"
          activeHost={{
            id: 'h1',
            name: 'MacStudio',
            os: 'darwin',
            arch: 'arm64',
            version: '0.7.0',
            online: true,
            lastSeenAt: now,
            lastAckSeq: 1,
            metrics: {},
            clis: [{ kind: 'claude', installed: true, version: '2.0.0' }],
            cloneRoot: '~/githome',
            revokedAt: null,
            createdAt: now,
          }}
          modelCatalogs={[]}
          modelChannels={[channel]}
          onProbeChannelModels={onProbeChannelModels}
          effectiveHarness="claude"
          effectiveChannelId="ch_1"
          effectiveModel="relay-model"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={vi.fn()}
        />,
      );
    });
    const probeBtn = probeContainer.querySelector<HTMLButtonElement>(
      'button[aria-label="探测自定义渠道模型列表"]',
    )!;
    expect(probeBtn).toBeTruthy();
    await act(async () => {
      probeBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onProbeChannelModels).toHaveBeenCalledWith('ch_1');
    expect(probeAlert()?.textContent).toContain('探测渠道模型失败');
    expect(probeContainer.querySelector('.v3-model-row')?.textContent).toContain('relay-model');

    const closeAlertBtn = probeAlert()!.querySelector<HTMLButtonElement>(
      'button[aria-label="关闭模型提示"]',
    )!;
    act(() => {
      closeAlertBtn.click();
    });
    expect(probeAlert()).toBeNull();

    act(() => probeRoot.unmount());
  });
});
