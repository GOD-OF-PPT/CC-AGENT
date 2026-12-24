// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../../components/layout/AppShell';
import {
  skillsApi,
  type HostItem,
  type ModelChannelItem,
  type StoredHarnessCatalogItem,
} from '../../lib/api';
import { isTopmostModalContainer } from '../../lib/useModalFocus';
import { Composer } from './Composer';
import { DEFAULT_DRAFT_GOAL_STATE, GoalHudPanel } from './composer/GoalHudPanel';
import { ModelPicker } from './composer/ModelPicker';
import { TextPreviewModal } from './timeline/TextPreviewModal';

const NOW_ISO = '2026-12-24T12:00:00.000Z';

function mockViewport(width: number, height: number, coarse: boolean) {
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
  window.matchMedia = vi.fn((q: string) => {
    const matchesMaxW = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesMaxH = (() => {
      const m = q.match(/max-height:\s*(\d+)px/);
      return m ? height <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMaxW || matchesMaxH || matchesPointer,
      media: q,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    };
  }) as unknown as typeof window.matchMedia;
}

function makeHost(): HostItem {
  return {
    id: 'h1',
    name: 'MacStudio',
    os: 'darwin',
    arch: 'arm64',
    version: '0.7.0',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 1,
    metrics: {},
    clis: [
      { kind: 'codex', installed: true, version: '1.0.0' },
      { kind: 'claude', installed: true, version: '2.0.0' },
      { kind: 'droid', installed: true, version: '0.9.0' },
    ],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
  };
}

function makeChannel(id: string, name: string): ModelChannelItem {
  return {
    id,
    slug: id,
    name,
    enabled: true,
    wireProtocol: 'openai_responses',
    carrierHarness: 'codex',
    authMode: 'bearer',
    baseUrl: 'https://relay.example.com/v1',
    hasApiKey: true,
    apiKeyMasked: 'sk-***',
    customHeaderKeys: [],
    models: [
      {
        id: 'custom-live-model',
        displayName: 'Custom Live Model',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        isDefault: true,
      },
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
  };
}

function makeTouchEvent(type: string, x: number, y: number): TouchEvent {
  const ev = new Event(type, { bubbles: true, cancelable: true }) as TouchEvent;
  Object.defineProperty(ev, 'touches', { value: [{ clientX: x, clientY: y }] });
  return ev;
}

function makePointerEvent(type: string, pointerType: 'mouse' | 'touch'): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  return ev;
}

describe('Web & Mobile PWA interaction boundary regressions', () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: origInnerWidth,
    });
    Object.defineProperty(window, 'innerHeight', {
      configurable: true,
      writable: true,
      value: origInnerHeight,
    });
    window.matchMedia = origMatchMedia;
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  it('keeps desktop collapsed mini-rail theme picker single-mounted and clickable across pointerdown + click and IME-safe Escape', () => {
    mockViewport(1440, 900, false);
    const onSelectThemePreset = vi.fn();
    const onToggleTheme = vi.fn();
    const outerEscapeSpy = vi.fn();
    window.addEventListener('keydown', outerEscapeSpy);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <AppShell
            user={{
              id: 'u1',
              username: 'gordon',
              displayName: 'Gordon',
              preferences: {
                theme: 'light',
                themePreset: 'song_zen',
                defaultCloneRootWindows: 'E:/githome',
                defaultCloneRootMac: '~/githome',
                dndEnabled: false,
                dndStart: '23:00',
                dndEnd: '08:00',
              },
              createdAt: NOW_ISO,
            }}
            theme="light"
            themePreset="song_zen"
            sidebarCollapsed={true}
            wsSnapshot={{ connected: true, phase: 'connected', rttMs: 20, attempt: 0, degraded: false }}
            hosts={[makeHost()]}
            projects={[]}
            unifiedSessions={[]}
            pendingApprovalCount={0}
            selectedHostId="h1"
            selection={{ kind: 'new', projectId: null }}
            onSelectHost={vi.fn()}
            onSelectSession={vi.fn()}
            onTogglePin={vi.fn()}
            onToggleSettle={vi.fn()}
            onOpenNewTask={vi.fn()}
            onOpenSettings={vi.fn()}
            onOpenJumpPalette={vi.fn()}
            onOpenSecondaryView={vi.fn()}
            onProbeOrReconnect={vi.fn()}
            onToggleTheme={onToggleTheme}
            onSelectThemePreset={onSelectThemePreset}
            onLogout={vi.fn()}
          >
            <div>workspace</div>
          </AppShell>,
        );
      });

      const miniRail = container.querySelector('.v5-desktop-mini-rail') as HTMLElement;
      expect(miniRail).toBeTruthy();

      const trigger = miniRail.querySelector('button[aria-label="切换视觉主题风格"]') as HTMLButtonElement;
      expect(trigger).toBeTruthy();
      act(() => {
        trigger.click();
      });

      // Only ONE theme popover should mount (inside mini-rail, not duplicated in collapsed sidebar)
      const popovers = container.querySelectorAll('[data-testid="theme-preset-popover"]');
      expect(popovers).toHaveLength(1);
      expect(miniRail.contains(popovers[0]!)).toBe(true);

      // Simulate real pointerdown + click on dark mode button inside mini-rail popover
      const darkBtn = popovers[0]!.querySelector('button[aria-label="切换深色"]') as HTMLButtonElement;
      expect(darkBtn).toBeTruthy();
      act(() => {
        darkBtn.dispatchEvent(makePointerEvent('pointerdown', 'mouse'));
        darkBtn.click();
      });
      expect(onToggleTheme).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll('[data-testid="theme-preset-popover"]')).toHaveLength(1);

      // IME composing Escape must NOT dismiss popover
      act(() => {
        const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        Object.defineProperty(imeEsc, 'isComposing', { value: true });
        window.dispatchEvent(imeEsc);
      });
      expect(container.querySelectorAll('[data-testid="theme-preset-popover"]')).toHaveLength(1);

      // Simulate real pointerdown + click on a theme preset option -> selects and closes
      const presetOpt = popovers[0]!.querySelectorAll('.v4-theme-preset-option')[0] as HTMLButtonElement;
      expect(presetOpt).toBeTruthy();
      act(() => {
        presetOpt.dispatchEvent(makePointerEvent('pointerdown', 'mouse'));
        presetOpt.click();
      });
      expect(onSelectThemePreset).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();

      // Reopen and verify non-IME Escape dismisses popover and stops propagation
      act(() => {
        trigger.click();
      });
      expect(container.querySelectorAll('[data-testid="theme-preset-popover"]')).toHaveLength(1);
      outerEscapeSpy.mockClear();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(container.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();
      expect(outerEscapeSpy).not.toHaveBeenCalled();

      act(() => root.unmount());
    } finally {
      window.removeEventListener('keydown', outerEscapeSpy);
    }
  });

  it('closes mobile drawer on thread tap in landscape phone mode (>860px wide, <=560px tall, coarse pointer) while preserving 5-item mobile dock', () => {
    mockViewport(932, 430, true);
    const onSelectSession = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <AppShell
          user={{
            id: 'u1',
            username: 'gordon',
            displayName: 'Gordon',
            preferences: {
              theme: 'light',
              themePreset: 'song_zen',
              defaultCloneRootWindows: 'E:/githome',
              defaultCloneRootMac: '~/githome',
              dndEnabled: false,
              dndStart: '23:00',
              dndEnd: '08:00',
            },
            createdAt: NOW_ISO,
          }}
          theme="light"
          themePreset="song_zen"
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 25, attempt: 0, degraded: false }}
          hosts={[makeHost()]}
          projects={[]}
          unifiedSessions={[
            {
              key: 'ext:ls1',
              kind: 'external',
              id: 'ls1',
              hostId: 'h1',
              harness: 'codex',
              title: 'Landscape Drawer Thread',
              subtitle: 'CC-AGENT',
              projectId: null,
              projectLabel: 'CC-AGENT',
              status: 'completed',
              activeWriting: false,
              pinned: false,
              pinOrder: 0,
              unread: false,
              lifecycleState: 'active',
              snoozedUntil: null,
              updatedAt: NOW_ISO,
              originKind: 'external_local',
            },
          ]}
          pendingApprovalCount={0}
          selectedHostId="h1"
          selection={{ kind: 'new', projectId: null }}
          onSelectHost={vi.fn()}
          onSelectSession={onSelectSession}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenJumpPalette={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onProbeOrReconnect={vi.fn()}
          onToggleTheme={vi.fn()}
          onSelectThemePreset={vi.fn()}
          onLogout={vi.fn()}
        >
          <div>workspace</div>
        </AppShell>,
      );
    });

    const sidebar = container.querySelector('aside.v3-sidebar') as HTMLElement;
    expect(sidebar.className).toContain('collapsed');

    const expandBtn = container.querySelector('button[aria-label="展开左侧会话轨"]') as HTMLButtonElement;
    expect(expandBtn).toBeTruthy();
    act(() => {
      expandBtn.click();
    });
    expect(sidebar.className).not.toContain('collapsed');
    expect(container.querySelectorAll('.v5-mobile-icon-dock > *')).toHaveLength(5);

    const row = container.querySelector('.v3-thread-row') as HTMLElement;
    expect(row).toBeTruthy();
    act(() => {
      row.click();
    });
    expect(onSelectSession).toHaveBeenCalledWith({ kind: 'external', id: 'ls1' });
    expect(sidebar.className).toContain('collapsed');

    act(() => root.unmount());
  });

  it('allows vertical touch scrolling inside wrapped .v3-model-rail on mobile sheets while blocking boundary overscroll bleed', () => {
    mockViewport(375, 667, true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const channels = [
      makeChannel('ch1', 'Channel One'),
      makeChannel('ch2', 'Channel Two'),
      makeChannel('ch3', 'Channel Three'),
      makeChannel('ch4', 'Channel Four'),
    ];

    act(() => {
      root.render(
        <ModelPicker
          open={true}
          onOpenChange={vi.fn()}
          composerMode="new"
          activeHost={makeHost()}
          modelCatalogs={[]}
          modelChannels={channels}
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

    const sheet = document.body.querySelector('.v3-model-popover.is-mobile-sheet') as HTMLElement;
    const rail = sheet.querySelector('.v3-model-rail') as HTMLElement;
    expect(sheet).toBeTruthy();
    expect(rail).toBeTruthy();

    // Emulate <=768px wrapped rail geometry (overflow-x: visible, overflow-y: auto, max-height: 164px)
    Object.defineProperty(rail, 'scrollWidth', { configurable: true, value: 355 });
    Object.defineProperty(rail, 'clientWidth', { configurable: true, value: 355 });
    Object.defineProperty(rail, 'scrollHeight', { configurable: true, value: 280 });
    Object.defineProperty(rail, 'clientHeight', { configurable: true, value: 164 });
    rail.scrollTop = 40;

    // Swiping vertically inside wrapped rail must NOT be prevented
    rail.dispatchEvent(makeTouchEvent('touchstart', 180, 260));
    const innerSwipe = makeTouchEvent('touchmove', 180, 220);
    rail.dispatchEvent(innerSwipe);
    expect(innerSwipe.defaultPrevented).toBe(false);

    // Overscrolling past top of rail MUST be prevented so background timeline never scrolls
    rail.scrollTop = 0;
    rail.dispatchEvent(makeTouchEvent('touchstart', 180, 220));
    const topOverscroll = makeTouchEvent('touchmove', 180, 260);
    rail.dispatchEvent(topOverscroll);
    expect(topOverscroll.defaultPrevented).toBe(true);

    act(() => root.unmount());
  });

  it('aligns Composer custom-channel effort cycling with live host catalogs and avoids unconditional touch pointerdown preventDefault on completion popovers', async () => {
    mockViewport(375, 667, true);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });

    const onChangeEffort = vi.fn();
    const channel = makeChannel('ch-live', 'Live Relay');
    const liveCatalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'h1',
        harness: 'codex',
        installed: true,
        models: [
          {
            id: 'custom-live-model',
            displayName: 'Custom Live Model',
            efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
            defaultEffort: 'high',
            isDefault: true,
          },
        ],
        defaultModel: 'custom-live-model',
        defaultEffort: 'high',
        source: 'live',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Composer
          composerMode="new"
          threadKey="new:test"
          activeTask={null}
          activeTaskPriorHarnesses={[]}
          activeHost={makeHost()}
          activeProjectId={null}
          modelCatalogs={liveCatalogs}
          modelChannels={[channel]}
          currentHarness="codex"
          currentChannelId="ch-live"
          currentModel="custom-live-model"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={onChangeEffort}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt="/"
          onChangePrompt={vi.fn()}
          chips={[]}
          onChangeChips={vi.fn()}
          attachments={[]}
          onChangeAttachments={vi.fn()}
          queueItems={[]}
          onDeleteQueueItem={vi.fn(async () => {})}
          onPromoteQueueItem={vi.fn(async () => {})}
          onResumeQueue={vi.fn(async () => {})}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew={true}
          onSubmit={vi.fn(async () => {})}
          onImmediateSwitchHarness={vi.fn(async () => {})}
          onInterrupt={vi.fn(async () => {})}
          onOpenDiff={vi.fn()}
          onOpenSwitchStrip={vi.fn()}
          onZoomImage={vi.fn()}
          onError={vi.fn()}
          onNotice={vi.fn()}
        />,
      );
    });

    // Completion popover row: touch pointerdown must NOT preventDefault (IME/mobile safe), mouse pointerdown keeps focus
    const rowBtn = container.querySelector('.cc-composer-popover .cc-popover-row') as HTMLButtonElement;
    expect(rowBtn).toBeTruthy();
    const touchDown = makePointerEvent('pointerdown', 'touch');
    rowBtn.dispatchEvent(touchDown);
    expect(touchDown.defaultPrevented).toBe(false);
    const mouseDown = makePointerEvent('pointerdown', 'mouse');
    rowBtn.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    // Open mobile '+' control deck and cycle effort: high -> xhigh (from live catalog ladder, NOT stale 3-tier low/med/high!)
    const moreBtn = container.querySelector('button[aria-label="更多发送选项"]') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    act(() => {
      moreBtn.click();
    });
    const effortTile = Array.from(document.body.querySelectorAll('.v5-deck-tile')).find((el) =>
      el.textContent?.includes('推理'),
    ) as HTMLButtonElement;
    expect(effortTile).toBeTruthy();
    act(() => {
      effortTile.click();
    });
    expect(onChangeEffort).toHaveBeenCalledWith('xhigh');

    await act(async () => root.unmount());
  });

  it('guards GoalHudPanel acceptance-criterion Enter key against IME composition', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <GoalHudPanel
          composerMode="new"
          taskGoal={null}
          draftGoal={DEFAULT_DRAFT_GOAL_STATE}
          openConfigurator={true}
          onCloseConfigurator={vi.fn()}
          onChangeDraftGoal={vi.fn()}
        />,
      );
    });

    const acInput = container.querySelector('.v3-goal-ac-input') as HTMLInputElement;
    expect(acInput).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(acInput, '完成单元测试');
      acInput.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // IME composition Enter must NOT add criterion
    act(() => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'isComposing', { value: true });
      acInput.dispatchEvent(ev);
    });
    expect(container.querySelectorAll('.v3-goal-ac-item')).toHaveLength(0);

    // keyCode 229 (Safari/Chromium IME) must NOT add criterion
    act(() => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true });
      acInput.dispatchEvent(ev);
    });
    expect(container.querySelectorAll('.v3-goal-ac-item')).toHaveLength(0);

    // Normal Enter adds criterion
    act(() => {
      acInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(container.querySelectorAll('.v3-goal-ac-item')).toHaveLength(1);
    expect(container.querySelector('.v3-goal-ac-title')?.textContent).toBe('完成单元测试');

    act(() => root.unmount());
  });

  it('registers TextPreviewModal in topmost modal stacking and enforces narrow mobile Queue/Model/Rename/Workflow guards', () => {
    const onClosePreview = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Simulate a lower modal backdrop (z-index 122) behind TextPreviewModal (z-index 128)
    const lowerBackdrop = document.createElement('div');
    lowerBackdrop.className = 'v3-modal-backdrop';
    lowerBackdrop.style.zIndex = '122';
    const lowerCard = document.createElement('div');
    lowerCard.className = 'v3-modal-card';
    lowerBackdrop.appendChild(lowerCard);
    document.body.appendChild(lowerBackdrop);

    act(() => {
      root.render(
        <TextPreviewModal
          target={{ name: 'log.txt', content: 'hello world' }}
          onClose={onClosePreview}
        />,
      );
    });

    const textBackdrop = document.body.querySelector('.v3-text-modal-backdrop') as HTMLElement;
    const textModal = document.body.querySelector('.v3-text-modal') as HTMLElement;
    expect(textBackdrop).toBeTruthy();
    expect(textModal).toBeTruthy();
    textBackdrop.style.zIndex = '128';

    expect(isTopmostModalContainer(textModal)).toBe(true);
    expect(isTopmostModalContainer(lowerCard)).toBe(false);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClosePreview).toHaveBeenCalledTimes(1);

    act(() => root.unmount());

    // Static invariants for mobile CSS & backdrop/IME guards
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8');
    const wbSrc = fs.readFileSync(path.resolve(__dirname, './WorkbenchPage.tsx'), 'utf8');
    const wfSrc = fs.readFileSync(path.resolve(__dirname, '../workflows/WorkflowPage.tsx'), 'utf8');

    expect(css).toContain('.v3-queue-head-actions,\n  .v3-queue-actions {\n    flex-wrap: wrap;');
    expect(css).toContain("html[data-kb-open='1'] .v3-model-popover.is-mobile-sheet .v3-model-rail");
    expect(css).toContain('.v3-model-popover.is-mobile-sheet .v3-model-effort-pill');
    expect(wbSrc).toContain('mobileRenameBackdropRef');
    expect(wbSrc).toContain('attachBackdropTouchLock(mobileRenameBackdropRef.current)');
    expect(wfSrc).toMatch(/if \(e\.nativeEvent\.isComposing \|\| e\.keyCode === 229\) return;\s*if \(e\.key === 'Enter'\) \{\s*e\.preventDefault\(\);\s*(?:e\.stopPropagation\(\);\s*)?commitCustomModel\(\);/);
  });
});
