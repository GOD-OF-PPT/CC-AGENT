// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRef } from 'react';
import { AppShell } from '../../components/layout/AppShell';
import { StudioSelect } from '../../components/ui/primitives';
import {
  projectsApi,
  skillsApi,
  type HostItem,
  type ModelChannelItem,
  type QuotaStateItem,
  type StoredHarnessCatalogItem,
} from '../../lib/api';
import { resolveQuotaDisplay } from '../../lib/quotaDisplay';
import { isTopmostModalContainer, useModalFocus } from '../../lib/useModalFocus';
import { ApprovalSheet, type ApprovalItem } from '../approvals/ApprovalSheet';
import { JumpPaletteModal } from '../modals/JumpPaletteModal';
import { ShortcutsHelpModal } from '../modals/ShortcutsHelpModal';
import { CodexQuotaInfoButton } from '../quotas/CodexQuotaInfoPopover';
import { Composer } from './Composer';
import { DEFAULT_DRAFT_GOAL_STATE, GoalHudPanel } from './composer/GoalHudPanel';
import { ModelPicker } from './composer/ModelPicker';
import { pushThreadStash } from './composer/stashStore';
import { TextPreviewModal } from './timeline/TextPreviewModal';
import { TimelineFindBar } from './timeline/TimelineFindBar';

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

      // Only ONE theme popover should mount (portaled to document.body with fixed positioning, not duplicated)
      const popovers = document.body.querySelectorAll('[data-testid="theme-preset-popover"]');
      expect(popovers).toHaveLength(1);
      expect(popovers[0]!.classList.contains('is-fixed-portal')).toBe(true);

      // Simulate real pointerdown + click on dark mode button inside mini-rail popover
      const darkBtn = popovers[0]!.querySelector('button[aria-label="切换深色"]') as HTMLButtonElement;
      expect(darkBtn).toBeTruthy();
      act(() => {
        darkBtn.dispatchEvent(makePointerEvent('pointerdown', 'mouse'));
        darkBtn.click();
      });
      expect(onToggleTheme).toHaveBeenCalledTimes(1);
      expect(document.body.querySelectorAll('[data-testid="theme-preset-popover"]')).toHaveLength(1);

      // IME composing Escape must NOT dismiss popover
      act(() => {
        const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        Object.defineProperty(imeEsc, 'isComposing', { value: true });
        window.dispatchEvent(imeEsc);
      });
      expect(document.body.querySelectorAll('[data-testid="theme-preset-popover"]')).toHaveLength(1);

      // Simulate real pointerdown + click on a theme preset option -> selects and closes
      const presetOpt = popovers[0]!.querySelectorAll('.v4-theme-preset-option')[0] as HTMLButtonElement;
      expect(presetOpt).toBeTruthy();
      act(() => {
        presetOpt.dispatchEvent(makePointerEvent('pointerdown', 'mouse'));
        presetOpt.click();
      });
      expect(onSelectThemePreset).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();

      // Reopen and verify non-IME Escape dismisses popover and stops propagation
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelectorAll('[data-testid="theme-preset-popover"]')).toHaveLength(1);
      outerEscapeSpy.mockClear();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(document.body.querySelector('[data-testid="theme-preset-popover"]')).toBeNull();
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
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const wbSrc = fs.readFileSync(path.resolve(__dirname, './WorkbenchPage.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const wfSrc = fs.readFileSync(path.resolve(__dirname, '../workflows/WorkflowPage.tsx'), 'utf8').replace(/\r\n/g, '\n');

    expect(css).toContain('.v3-queue-head-actions,\n  .v3-queue-actions {\n    flex-wrap: wrap;');
    expect(css).toContain("html[data-kb-open='1'] .v3-model-popover.is-mobile-sheet .v3-model-rail");
    expect(css).toContain('.v3-model-popover.is-mobile-sheet .v3-model-effort-pill');
    expect(wbSrc).toContain('mobileRenameBackdropRef');
    expect(wbSrc).toContain('attachBackdropTouchLock(mobileRenameBackdropRef.current)');
    expect(wfSrc).toMatch(/if \(e\.nativeEvent\.isComposing \|\| e\.keyCode === 229\) return;\s*if \(e\.key === 'Enter'\) \{\s*e\.preventDefault\(\);\s*(?:e\.stopPropagation\(\);\s*)?commitCustomModel\(\);/);
  });

  it('isolates Escape inside ApprovalSheet so closing rejection note or disarming QuestionCard skip confirm never closes the sheet', () => {
    mockViewport(1280, 800, false);
    const onClose = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const shellApproval: ApprovalItem = {
      id: 'apr-note-esc',
      taskId: 't1',
      sessionId: 's1',
      hostId: 'h1',
      harness: 'codex',
      category: 'shell',
      title: '执行高危命令',
      commandText: 'rm -rf build',
      filePath: null,
      status: 'pending',
      decisionNote: null,
      requestedAt: NOW_ISO,
      resolvedAt: null,
    };

    act(() => {
      root.render(
        <ApprovalSheet approval={shellApproval} onDecide={vi.fn(async () => {})} onClose={onClose} />,
      );
    });

    // Open rejection note input (re-renders ApprovalCard with showNote=true)
    const noteToggle = container.querySelector<HTMLButtonElement>('[data-approval-note-toggle="true"]');
    expect(noteToggle).toBeTruthy();
    act(() => {
      noteToggle!.click();
    });
    const noteInput = container.querySelector<HTMLInputElement>('.v3-approval-note-row input');
    expect(noteInput).toBeTruthy();

    // Type into note input to verify keystrokes never break listener priority
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(noteInput!, '先补充测试');
      noteInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // IME composing Escape must neither close note input nor close sheet
    act(() => {
      const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(imeEsc, 'isComposing', { value: true });
      window.dispatchEvent(imeEsc);
    });
    expect(container.querySelector('.v3-approval-note-row')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();

    // First real Escape closes ONLY the note input, NOT ApprovalSheet
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(container.querySelector('.v3-approval-note-row')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape dismisses ApprovalSheet exactly once (never double-fires)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // QuestionCard inside ApprovalSheet: armed skipConfirm disarms on first Escape without dismissing sheet
    onClose.mockClear();
    const questionApproval: ApprovalItem = {
      id: 'apr-q-esc',
      taskId: 't1',
      sessionId: 's1',
      hostId: 'h1',
      harness: 'codex',
      category: 'user_question',
      title: '需要确认方案',
      commandText: null,
      filePath: null,
      rawInputJson: {
        questions: [
          {
            id: 'q1',
            header: '部署方式',
            question: '选择发布策略',
            options: [{ label: '灰度发布' }, { label: '全量发布' }],
          },
        ],
      },
      status: 'pending',
      decisionNote: null,
      requestedAt: NOW_ISO,
      resolvedAt: null,
    };

    act(() => {
      root.render(
        <ApprovalSheet approval={questionApproval} onDecide={vi.fn(async () => {})} onClose={onClose} />,
      );
    });

    // Select an option so clicking "跳过" arms two-step useConfirmArm
    const radio = container.querySelector<HTMLInputElement>('input[type="radio"]');
    expect(radio).toBeTruthy();
    act(() => {
      radio!.click();
    });
    const skipBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('跳过'),
    );
    expect(skipBtn).toBeTruthy();
    act(() => {
      skipBtn!.click();
    });
    expect(skipBtn!.textContent).toContain('确认');

    // First Escape disarms skipConfirm ONLY -> ApprovalSheet stays open & answer preserved
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(skipBtn!.textContent).not.toContain('确认');
    expect(radio!.checked).toBe(true);

    // Second Escape closes ApprovalSheet
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
  });

  it('isolates child Escape inside Composer mobile control deck & stash sheet and uses 3x2 grid at 320px', async () => {
    mockViewport(320, 640, true);
    vi.spyOn(skillsApi, 'list').mockResolvedValue({ items: [] });
    pushThreadStash('new:deck-esc', { prompt: '已暂存的长草稿内容', chips: [] });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <Composer
          composerMode="new"
          threadKey="new:deck-esc"
          activeTask={null}
          activeTaskPriorHarnesses={[]}
          activeHost={makeHost()}
          activeProjectId={null}
          modelCatalogs={[]}
          modelChannels={[]}
          currentHarness="codex"
          currentModel="gpt-5.4"
          currentEffort="high"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={vi.fn()}
          onChangeModel={vi.fn()}
          onChangeEffort={vi.fn()}
          onChangePerm={vi.fn()}
          onChangeDraftMode={vi.fn()}
          prompt=""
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

    // Open mobile '+' control deck -> 6 quick-insert tiles rendered cleanly
    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="更多发送选项"]');
    expect(moreBtn).toBeTruthy();
    act(() => {
      moreBtn!.click();
    });
    const deckSheet = document.body.querySelector('.v5-composer-deck-sheet');
    expect(deckSheet).toBeTruthy();
    expect(deckSheet!.querySelectorAll('.v5-deck-top-strip > button')).toHaveLength(6);

    // Open child StudioSelect permission dropdown inside control deck
    const permTrigger = deckSheet!.querySelector<HTMLButtonElement>('button[aria-label="切换权限档位"]');
    expect(permTrigger).toBeTruthy();
    act(() => {
      permTrigger!.click();
    });
    expect(document.body.querySelector('.cc-studio-select-menu')).toBeTruthy();

    // First Escape closes ONLY StudioSelect menu; control deck sheet remains open
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.cc-studio-select-menu')).toBeNull();
    expect(document.body.querySelector('.v5-composer-deck-sheet')).toBeTruthy();

    // Second Escape closes the control deck sheet
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.v5-composer-deck-sheet')).toBeNull();

    // Open mobile Stash sheet -> arm "清空全部" -> first Escape only disarms without closing sheet
    const viewStashBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-stash-pill button')).find((b) =>
      b.textContent?.includes('查看全文') || b.textContent?.includes('全部'),
    );
    expect(viewStashBtn).toBeTruthy();
    act(() => {
      viewStashBtn!.click();
    });
    const stashSheet = document.body.querySelector('.v3-stash-popover.is-mobile-sheet');
    expect(stashSheet).toBeTruthy();
    const clearAllBtn = Array.from(stashSheet!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('清空全部'),
    );
    expect(clearAllBtn).toBeTruthy();
    act(() => {
      clearAllBtn!.click();
    });
    expect(clearAllBtn!.textContent).toContain('确认清空');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.v3-stash-popover.is-mobile-sheet')).toBeTruthy();
    expect(clearAllBtn!.textContent).toBe('清空全部');

    // Second Escape closes Stash sheet
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.v3-stash-popover.is-mobile-sheet')).toBeNull();

    // Verify 320px/375px CSS grid safety on mobile control deck & 5-item mobile dock
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toMatch(/\.v5-deck-top-strip\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/);
    expect(css).toMatch(/\.v5-mobile-icon-dock\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*repeat\(5,\s*minmax\(0,\s*1fr\)\);/);

    await act(async () => root.unmount());
  });

  it('guards mobile sidebar drawer Escape against IME composition and restores focus from thread action sheet without closing drawer', () => {
    mockViewport(375, 667, true);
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
          wsSnapshot={{ connected: true, phase: 'connected', rttMs: 22, attempt: 0, degraded: false }}
          hosts={[makeHost()]}
          projects={[]}
          unifiedSessions={[
            {
              key: 'ext:s-ime',
              kind: 'external',
              id: 's-ime',
              hostId: 'h1',
              harness: 'codex',
              title: 'IME Drawer Thread',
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
          onSelectSession={vi.fn()}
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

    const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-label="展开左侧会话轨"]');
    expect(expandBtn).toBeTruthy();
    act(() => {
      expandBtn!.click();
    });
    const sidebar = container.querySelector('aside.v3-sidebar') as HTMLElement;
    expect(sidebar.className).not.toContain('collapsed');

    // IME composing Escape on the sidebar search trigger must NOT close mobile drawer
    const searchTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="全局搜索"]');
    expect(searchTrigger).toBeTruthy();
    act(() => {
      searchTrigger!.focus();
      const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(imeEsc, 'isComposing', { value: true });
      searchTrigger!.dispatchEvent(imeEsc);
    });
    expect(sidebar.className).not.toContain('collapsed');

    act(() => {
      const ime229 = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true });
      searchTrigger!.dispatchEvent(ime229);
    });
    expect(sidebar.className).not.toContain('collapsed');

    // Open mobile thread action sheet via ⋯ button -> first Escape closes sheet & restores focus, keeping drawer open
    const moreBtn = container.querySelector<HTMLButtonElement>('.v3-thread-more-btn');
    expect(moreBtn).toBeTruthy();
    act(() => {
      moreBtn!.focus();
      moreBtn!.click();
    });
    expect(document.body.querySelector('.v3-thread-action-sheet')).toBeTruthy();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.v3-thread-action-sheet')).toBeNull();
    expect(sidebar.className).not.toContain('collapsed');
    expect(document.activeElement).toBe(moreBtn);

    // Second Escape closes the mobile drawer cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(sidebar.className).toContain('collapsed');

    act(() => root.unmount());
  });

  it('preserves Tab focus inside portaled CodexQuotaInfoPopover and searchable StudioSelect within useModalFocus modals and yields to Lightbox/Quota sheets', () => {
    mockViewport(1280, 820, false);
    const onCloseModal = vi.fn();
    const quotaItem: QuotaStateItem = {
      id: 'qst_modal_tab',
      hostId: 'h1',
      harness: 'codex',
      modelKey: 'codex-account',
      usedPercent: 12,
      status: 'normal',
      resetAt: '2026-12-31T00:00:00Z',
      source: 'active_rpc',
      detail: {
        planType: 'pro',
        accountEmail: 'dev@example.com',
        accountType: 'chatgpt',
        primaryUsedPercent: 12,
        windowDurationMins: 10080,
      },
      updatedAt: NOW_ISO,
    };
    const disp = resolveQuotaDisplay(quotaItem, Date.parse(NOW_ISO));

    function ModalHarness() {
      const cardRef = useRef<HTMLDivElement | null>(null);
      useModalFocus({ open: true, containerRef: cardRef, onClose: onCloseModal });
      return (
        <div className="v3-modal-backdrop" role="dialog" aria-modal="true" style={{ zIndex: 120 }}>
          <div ref={cardRef} className="v3-modal-card">
            <button type="button" data-testid="modal-first-btn">
              主按钮
            </button>
            <StudioSelect
              value="codex"
              searchable
              ariaLabel="引擎筛选"
              options={[
                { value: 'codex', label: 'Codex' },
                { value: 'claude', label: 'Claude Code' },
              ]}
              onChange={() => {}}
            />
            <CodexQuotaInfoButton disp={disp} hostName="MacStudio" onRefresh={vi.fn(async () => {})} />
          </div>
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<ModalHarness />);
    });

    const firstModalBtn = container.querySelector<HTMLButtonElement>('[data-testid="modal-first-btn"]')!;
    const quotaTrigger = container.querySelector<HTMLButtonElement>('.v4-quota-info-btn')!;
    const selectTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="引擎筛选"]')!;

    // 1. Open portaled CodexQuotaInfoPopover -> Tab must stay inside popover, never yanked back to modal-first-btn
    act(() => {
      quotaTrigger.click();
    });
    const quotaPopover = document.body.querySelector<HTMLElement>('.v4-quota-info-popover')!;
    expect(quotaPopover).toBeTruthy();
    act(() => {
      quotaPopover.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(quotaPopover.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(firstModalBtn);

    // First Escape closes only CodexQuotaInfoPopover without dismissing parent useModalFocus modal
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('.v4-quota-info-popover')).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();

    // 2. Open searchable StudioSelect -> Tab closes menu and restores focus to selectTrigger inside modal
    act(() => {
      selectTrigger.click();
    });
    const searchInput = document.body.querySelector<HTMLInputElement>('.cc-studio-select-search-input')!;
    expect(searchInput).toBeTruthy();
    act(() => {
      searchInput.focus();
      const tabEv = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      searchInput.dispatchEvent(tabEv);
    });
    expect(document.body.querySelector('.cc-studio-select-menu')).toBeNull();
    expect(document.activeElement).toBe(selectTrigger);

    // 3. Lightbox & mobile quota sheet layers take topmost stacking precedence over lower modal cards
    const modalCard = container.querySelector<HTMLElement>('.v3-modal-card')!;
    const lightbox = document.createElement('div');
    lightbox.className = 'cc-lightbox-backdrop';
    lightbox.style.zIndex = '140';
    document.body.appendChild(lightbox);
    expect(isTopmostModalContainer(modalCard)).toBe(false);
    expect(isTopmostModalContainer(lightbox)).toBe(true);
    lightbox.remove();

    const quotaSheet = document.createElement('div');
    quotaSheet.className = 'v4-quota-info-sheet-backdrop';
    quotaSheet.style.zIndex = '140';
    document.body.appendChild(quotaSheet);
    expect(isTopmostModalContainer(modalCard)).toBe(false);
    expect(isTopmostModalContainer(quotaSheet)).toBe(true);
    quotaSheet.remove();

    act(() => root.unmount());
  });

  it('prevents JumpPaletteModal from hijacking Tab/Enter when ShortcutsHelpModal is stacked on top and enforces <=1 badge on file rows', async () => {
    vi.spyOn(projectsApi, 'searchFiles').mockResolvedValue({
      items: [
        { path: 'apps/web/src/App.tsx', score: 100 },
        { path: 'apps/web/src/styles/theme.css', score: 95 },
        { path: 'apps/web/src/lib/useModalFocus.ts', score: 90 },
        { path: 'apps/web/src/features/modals/JumpPaletteModal.tsx', score: 88 },
        { path: 'apps/web/src/features/modals/SettingsModal.tsx', score: 86 },
        { path: 'apps/web/src/features/workbench/WorkbenchPage.tsx', score: 84 },
        { path: 'apps/web/src/features/workbench/Composer.tsx', score: 82 },
      ],
    });
    const onOpenWorkspaceFile = vi.fn();
    const onCloseJump = vi.fn();
    const onCloseHelp = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <>
            <JumpPaletteModal
              open={true}
              initialMode="files"
              unifiedSessions={[]}
              activeTaskId={null}
              activeProjectId="p1"
              onClose={onCloseJump}
              onSelectSession={vi.fn()}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
              onOpenNewTask={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenSecondaryView={vi.fn()}
              onToggleTheme={vi.fn()}
            />
            <ShortcutsHelpModal open={true} onClose={onCloseHelp} />
          </>,
        );
      });

      // Wait for 160ms debounced file search
      await act(async () => {
        await new Promise((r) => setTimeout(r, 200));
      });

      const jumpBackdrop = container.querySelector<HTMLElement>('.v3-jump-backdrop')!;
      const helpBackdrop = container.querySelector<HTMLElement>('.v3-shortcuts-backdrop')!;
      jumpBackdrop.style.zIndex = '122';
      helpBackdrop.style.zIndex = '132';

      // Plain file rows (both idx < 6 quick-shortcut rows and idx >= 6 "文件" rows) must enforce V6 <= 1 badge per row
      let fileRows = Array.from(jumpBackdrop.querySelectorAll('.v3-jump-row'));
      expect(fileRows).toHaveLength(7);
      for (const row of fileRows) {
        expect(row.querySelectorAll('.v3-kbd, .v3-meta-tag').length).toBeLessThanOrEqual(1);
      }

      // Type path:line query to test L42 line-jump badge exclusivity as well
      const jumpInput = jumpBackdrop.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      await act(async () => {
        setter.call(jumpInput, 'App.tsx:42');
        jumpInput.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
      });
      fileRows = Array.from(jumpBackdrop.querySelectorAll('.v3-jump-row'));
      expect(fileRows.length).toBeGreaterThan(0);
      for (const row of fileRows) {
        expect(row.querySelectorAll('.v3-kbd, .v3-meta-tag').length).toBeLessThanOrEqual(1);
      }
      expect(fileRows[0]!.textContent).toContain('L42');

      // While ShortcutsHelpModal is stacked on top, Tab and Enter must NOT be hijacked by JumpPaletteModal
      const filesModeChip = jumpBackdrop.querySelector<HTMLButtonElement>('.v3-jump-mode-chip.active')!;
      expect(filesModeChip.textContent).toContain('文件');

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
        const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
        window.dispatchEvent(enterEv);
        expect(enterEv.defaultPrevented).toBe(false);
      });
      expect(onOpenWorkspaceFile).not.toHaveBeenCalled();
      expect(jumpBackdrop.querySelector('.v3-jump-mode-chip.active')?.textContent).toContain('文件');

      // Escape closes topmost ShortcutsHelpModal only
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });
      expect(onCloseHelp).toHaveBeenCalledTimes(1);
      expect(onCloseJump).not.toHaveBeenCalled();

      // Close ShortcutsHelpModal while preserving JumpPaletteModal instance -> Enter now executes top file entry with line 42
      await act(async () => {
        root.render(
          <>
            <JumpPaletteModal
              open={true}
              initialMode="files"
              unifiedSessions={[]}
              activeTaskId={null}
              activeProjectId="p1"
              onClose={onCloseJump}
              onSelectSession={vi.fn()}
              onOpenWorkspaceFile={onOpenWorkspaceFile}
              onOpenNewTask={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenSecondaryView={vi.fn()}
              onToggleTheme={vi.fn()}
            />
            <ShortcutsHelpModal open={false} onClose={onCloseHelp} />
          </>,
        );
      });
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(onOpenWorkspaceFile).toHaveBeenCalledWith('apps/web/src/App.tsx', 42);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('closes the timeline search on Escape from its controls without dismissing the parent', () => {
    mockViewport(320, 640, true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenChange = vi.fn();
    const onParentKeyDown = vi.fn();
    act(() => {
      root.render(
        <div onKeyDown={onParentKeyDown}>
          <TimelineFindBar open onOpenChange={onOpenChange} containerRef={{ current: container }} contentVersion={1} />
        </div>,
      );
    });
    const escape = (target: HTMLElement, options: KeyboardEventInit = {}) => {
      target.focus();
      const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
      act(() => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
    const close = container.querySelector<HTMLButtonElement>('button[aria-label^="关闭搜索"]')!;
    expect(escape(input, { isComposing: true })).toBe(false);
    expect(escape(close, { keyCode: 229 })).toBe(false);
    expect(onOpenChange).not.toHaveBeenCalled();
    onParentKeyDown.mockClear();
    expect(escape(close)).toBe(true);
    expect(escape(input)).toBe(true);
    expect(onOpenChange.mock.calls).toEqual([[false], [false]]);
    expect(onParentKeyDown).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it('blocks TimelineFindBar Cmd/Ctrl+F hijack while a modal dialog is open and preserves 320px/375px 5-tab secondary responsive CSS', () => {
    const onOpenFind = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    function FindHarness({ showDialog }: { showDialog: boolean }) {
      const paneRef = useRef<HTMLDivElement | null>(null);
      return (
        <div className="cc-center-pane" ref={paneRef}>
          <TimelineFindBar open={false} onOpenChange={onOpenFind} containerRef={paneRef} contentVersion={1} />
          {showDialog && <div role="dialog" aria-modal="true">活跃弹窗</div>}
        </div>
      );
    }

    act(() => {
      root.render(<FindHarness showDialog={true} />);
    });

    const blockedFind = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(blockedFind);
    });
    expect(onOpenFind).not.toHaveBeenCalled();
    expect(blockedFind.defaultPrevented).toBe(false);

    act(() => {
      root.render(<FindHarness showDialog={false} />);
    });
    const allowedFind = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(allowedFind);
    });
    expect(onOpenFind).toHaveBeenCalledWith(true);
    expect(allowedFind.defaultPrevented).toBe(true);

    act(() => root.unmount());

    // Verify 320px/375px responsive invariants for 5-tab secondary modal header & segmented bars
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    const autoSrc = fs
      .readFileSync(path.resolve(__dirname, '../automations/AutomationsUsagePage.tsx'), 'utf8')
      .replace(/\r\n/g, '\n');

    expect(css).not.toMatch(/\.cc-secondary-tabs\s*\{\s*display:\s*grid\s*!important;\s*grid-template-columns:\s*repeat\(4,/);
    expect(css).toContain('.cc-secondary-tabs {\n    display: inline-flex !important;');
    expect(css).toContain('.v3-secondary-modal-body .v3-segmented {\n  max-width: 100%;\n  flex-wrap: wrap;');
    expect(autoSrc).toContain('className="v3-segmented cc-auto-section-tabs"');
  });

  it('traps Tab in mobile ModelPicker sheet, yields Escape/Mod+Shift+M to higher stacked modals, and swallows single backdrop click on desktop', () => {
    // 1. Mobile bottom sheet (375px): Tab stays trapped inside .v3-model-popover.is-mobile-sheet
    mockViewport(375, 667, true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onOpenChange = vi.fn();
    const catalogs: StoredHarnessCatalogItem[] = [
      {
        hostId: 'h1',
        harness: 'codex',
        installed: true,
        models: [
          { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', efforts: ['low', 'high'], defaultEffort: 'high', isDefault: true },
          { id: 'gpt-5-mini', displayName: 'GPT-5 Mini', efforts: ['low'], defaultEffort: 'low', isDefault: false },
        ],
        source: 'cli_live',
        probedAt: NOW_ISO,
        updatedAt: NOW_ISO,
      },
    ];

    const renderPicker = (opts: { open: boolean; higherModal?: boolean; inParentModal?: boolean; onParentBackdropClick?: () => void }) => {
      const inner = (
        <ModelPicker
          open={opts.open}
          onOpenChange={onOpenChange}
          composerMode="new"
          activeHost={makeHost()}
          modelCatalogs={catalogs}
          effectiveHarness="codex"
          effectiveModel="gpt-6.2-sol"
          effectiveEffort="high"
          pendingCrossHarness={false}
          parallelChoices={[]}
          onChangeParallelChoices={vi.fn()}
          onSelectModel={vi.fn()}
        />
      );
      return (
        <>
          <button type="button" data-testid="bg-outside-btn">背景按钮</button>
          {opts.inParentModal ? (
            <div className="v3-modal-backdrop" data-testid="parent-backdrop" onClick={opts.onParentBackdropClick}>
              <div className="v3-modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
                {inner}
              </div>
            </div>
          ) : (
            inner
          )}
          {opts.higherModal && (
            <div className="v3-modal-backdrop v3-shortcuts-backdrop" style={{ zIndex: 200 }}>
              <div role="dialog" aria-modal="true" tabIndex={-1} data-testid="higher-modal">
                <button type="button" data-testid="higher-modal-btn">高层弹窗按钮</button>
              </div>
            </div>
          )}
        </>
      );
    };

    try {
      act(() => {
        root.render(renderPicker({ open: true }));
      });
      const sheet = document.body.querySelector<HTMLElement>('.v3-model-popover.is-mobile-sheet');
      expect(sheet).toBeTruthy();

      // Move focus to last focusable button inside mobile sheet and press Tab -> wraps to first focusable inside sheet
      const focusables = Array.from(
        sheet!.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'),
      );
      expect(focusables.length).toBeGreaterThan(2);
      const firstFocusable = focusables[0]!;
      const lastFocusable = focusables[focusables.length - 1]!;
      act(() => {
        lastFocusable.focus();
      });
      const tabEvt = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(tabEvt);
      });
      expect(tabEvt.defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(firstFocusable);

      // 2. When a higher stacked modal opens above ModelPicker, Escape & Cmd+Shift+M yield to higher modal
      act(() => {
        root.render(renderPicker({ open: true, higherModal: true }));
      });
      const higherBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="higher-modal-btn"]')!;
      act(() => {
        higherBtn.focus();
      });
      onOpenChange.mockClear();
      const escEvt = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(escEvt);
      });
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(escEvt.defaultPrevented).toBe(false);
      expect(document.activeElement).toBe(higherBtn);

      const toggleEvt = new KeyboardEvent('keydown', {
        key: 'm',
        metaKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        window.dispatchEvent(toggleEvt);
      });
      expect(onOpenChange).not.toHaveBeenCalled();

      // 3. Desktop popover inside parent modal: clicking .v3-modal-backdrop closes ONLY ModelPicker (1-layer swallow)
      mockViewport(1280, 800, false);
      const onParentBackdropClick = vi.fn();
      act(() => {
        root.render(renderPicker({ open: true, inParentModal: true, onParentBackdropClick }));
      });
      const parentBackdrop = container.querySelector<HTMLElement>('[data-testid="parent-backdrop"]')!;
      onOpenChange.mockClear();
      act(() => {
        parentBackdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
        parentBackdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onParentBackdropClick).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('keeps StudioSelect Escape & outside-pointerdown isolated behind higher modals and swallows single parent backdrop clicks', () => {
    mockViewport(1280, 800, false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onParentBackdropClick = vi.fn();
    const onChange = vi.fn();

    const renderSelect = (higherModal: boolean) => (
      <>
        <div className="v3-modal-backdrop" data-testid="select-parent-backdrop" onClick={onParentBackdropClick}>
          <div className="v3-modal-card" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <StudioSelect
              value="a"
              ariaLabel="测试选择器"
              options={[
                { value: 'a', label: '选项 A' },
                { value: 'b', label: '选项 B' },
              ]}
              onChange={onChange}
            />
          </div>
        </div>
        {higherModal && (
          <div className="v3-modal-backdrop v3-confirm-modal-backdrop" style={{ zIndex: 200 }}>
            <div role="dialog" aria-modal="true" tabIndex={-1}>
              <button type="button" data-testid="top-confirm-btn">高层确认弹窗</button>
            </div>
          </div>
        )}
      </>
    );

    try {
      act(() => {
        root.render(renderSelect(false));
      });
      const trigger = container.querySelector<HTMLButtonElement>('.cc-studio-select')!;
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.cc-studio-select-menu')).toBeTruthy();

      // Open higher modal on top -> Escape must NOT close StudioSelect or steal focus from higher modal
      act(() => {
        root.render(renderSelect(true));
      });
      const topBtn = container.querySelector<HTMLButtonElement>('[data-testid="top-confirm-btn"]')!;
      act(() => {
        topBtn.focus();
      });
      const escEvt = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        window.dispatchEvent(escEvt);
      });
      expect(escEvt.defaultPrevented).toBe(false);
      expect(document.body.querySelector('.cc-studio-select-menu')).toBeTruthy();
      expect(document.activeElement).toBe(topBtn);

      // Remove higher modal -> clicking parent modal backdrop closes ONLY StudioSelect (swallowing backdrop click)
      act(() => {
        root.render(renderSelect(false));
      });
      const backdrop = container.querySelector<HTMLElement>('[data-testid="select-parent-backdrop"]')!;
      act(() => {
        backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }));
        backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(document.body.querySelector('.cc-studio-select-menu')).toBeNull();
      expect(onParentBackdropClick).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
    }
  });

  it('blocks AppShell mobile right-swipe drawer gesture while a modal dialog overlay is open and enforces 44px LocalPermissionPicker mobile buttons', () => {
    mockViewport(375, 667, true);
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
            wsSnapshot={{ connected: true, phase: 'connected', rttMs: 22, attempt: 0, degraded: false }}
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
            onToggleTheme={vi.fn()}
            onSelectThemePreset={vi.fn()}
            onLogout={vi.fn()}
          >
            <div data-testid="swipe-surface">workspace</div>
          </AppShell>,
        );
      });

      const sidebar = container.querySelector<HTMLElement>('aside.v3-sidebar')!;
      const surface = container.querySelector<HTMLElement>('[data-testid="swipe-surface"]')!;
      expect(sidebar.className).toContain('collapsed');

      // Mount a portaled modal sheet overlay on document.body -> right-swipe on main MUST NOT open drawer
      const overlay = document.createElement('div');
      overlay.className = 'cc-local-perm-popover is-mobile-sheet';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      document.body.appendChild(overlay);

      const fireTouch = (type: string, clientX: number, clientY: number) => {
        const evt = new Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
        Object.defineProperty(evt, 'touches', { value: [{ clientX, clientY }] });
        surface.dispatchEvent(evt);
      };

      try {
        act(() => {
          fireTouch('touchstart', 36, 220);
          fireTouch('touchmove', 120, 224);
          fireTouch('touchend', 120, 224);
        });
        expect(sidebar.className).toContain('collapsed');
      } finally {
        overlay.remove();
      }

      // After overlay closes, right-swipe from x=36 -> x=120 opens mobile drawer normally
      act(() => {
        fireTouch('touchstart', 36, 220);
        fireTouch('touchmove', 120, 224);
        fireTouch('touchend', 120, 224);
      });
      expect(sidebar.className).not.toContain('collapsed');
    } finally {
      act(() => root.unmount());
    }

    // Verify coarse-pointer 44px touch target floor on LocalPermissionPicker footer/error buttons
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8').replace(/\r\n/g, '\n');
    expect(css).toMatch(/\.cc-local-perm-footer \.cc-mini-btn,\s*\.cc-local-perm-error \.cc-mini-btn\s*\{[^}]*min-height:\s*44px\s*!important;/s);
  });
});
