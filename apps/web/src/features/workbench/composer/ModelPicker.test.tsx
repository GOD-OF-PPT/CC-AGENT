// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

    const railTabs = Array.from(container.querySelectorAll('.v3-model-rail-btn')) as HTMLButtonElement[];
    const tabLabels = railTabs.map((b) => b.querySelector('.v3-model-rail-name')?.textContent?.trim());
    expect(tabLabels).toEqual(['Codex', 'Claude', 'Droid', 'Antigravity', 'DSH']);

    // Switch rail to Claude and pick Claude Opus 4.6
    const claudeTab = railTabs.find((b) => b.textContent?.includes('Claude'))!;
    act(() => {
      claudeTab.click();
    });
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
});
