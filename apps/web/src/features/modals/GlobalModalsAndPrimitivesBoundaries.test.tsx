// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConfirmModal,
  hasActiveConfirmArm,
  useConfirmArm,
  useKeyedConfirmArm,
} from '../../components/ui/ConfirmArm';
import { DisabledHint, StudioSelect } from '../../components/ui/primitives';
import {
  ApiError,
  authApi,
  projectsApi,
  type AuthUser,
  type HostItem,
  type ProjectItem,
  type StoredHarnessCatalogItem,
} from '../../lib/api';
import { useModalFocus } from '../../lib/useModalFocus';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { ModelChannelsPanel } from '../channels/ModelChannelsPanel';
import type { UnifiedSessionItem } from '../workbench/sessionGrouping';
import { JumpPaletteModal } from './JumpPaletteModal';
import { SettingsModal, type SettingsModalTab } from './SettingsModal';
import { ShortcutsHelpModal } from './ShortcutsHelpModal';

const NOW_ISO = '2026-12-28T08:00:00.000Z';

const MOCK_USER: AuthUser = {
  id: 'u_r5',
  username: 'owner',
  displayName: 'Owner',
  preferences: {
    theme: 'light',
    themePreset: 'classic',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: false,
    dndStart: '23:00',
    dndEnd: '07:00',
  },
  createdAt: NOW_ISO,
};

const WS_CONNECTED: WsPhaseSnapshot = {
  connected: true,
  phase: 'connected',
  rttMs: 18,
  attempt: 0,
  degraded: false,
};

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'host_1',
    name: 'mac-studio',
    os: 'darwin',
    arch: 'arm64',
    version: '0.2.0',
    online: true,
    lastSeenAt: NOW_ISO,
    lastAckSeq: 1,
    metrics: {},
    clis: [],
    cloneRoot: '~/githome',
    revokedAt: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'proj_1',
    hostId: 'host_1',
    name: 'cc-agent',
    repoPath: '/Users/dev/cc-agent',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<StoredHarnessCatalogItem> = {}): StoredHarnessCatalogItem {
  return {
    hostId: 'host_1',
    harness: 'codex',
    installed: true,
    authenticated: true,
    source: 'live',
    models: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }],
    probedAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeSession(overrides: Partial<UnifiedSessionItem> = {}): UnifiedSessionItem {
  return {
    key: 'task:t_1',
    kind: 'task',
    id: 't_1',
    hostId: 'host_1',
    projectId: 'proj_1',
    projectLabel: 'cc-agent',
    harness: 'codex',
    title: '排查移动端弹窗焦点与边界',
    subtitle: 'feat/r5',
    updatedAt: NOW_ISO,
    status: 'running',
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: false,
    originKind: 'managed',
    ...overrides,
  };
}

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

function mockVisualViewport(
  vv: { width: number; height: number; offsetLeft?: number; offsetTop?: number; scale?: number } | undefined,
): () => void {
  const origDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    writable: true,
    value: vv
      ? {
          width: vv.width,
          height: vv.height,
          offsetLeft: vv.offsetLeft ?? 0,
          offsetTop: vv.offsetTop ?? 0,
          scale: vv.scale ?? 1,
          addEventListener: () => {},
          removeEventListener: () => {},
        }
      : undefined,
  });
  return () => {
    if (origDesc) {
      Object.defineProperty(window, 'visualViewport', origDesc);
    } else {
      delete (window as { visualViewport?: unknown }).visualViewport;
    }
  };
}

function mockNavigatorPlatform(platform: string, userAgent: string): () => void {
  const origPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
  const origUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  const origUserAgentData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');

  Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });

  return () => {
    if (origPlatform) Object.defineProperty(navigator, 'platform', origPlatform);
    else delete (navigator as { platform?: string }).platform;
    if (origUserAgent) Object.defineProperty(navigator, 'userAgent', origUserAgent);
    else delete (navigator as { userAgent?: string }).userAgent;
    if (origUserAgentData) Object.defineProperty(navigator, 'userAgentData', origUserAgentData);
    else delete (navigator as { userAgentData?: unknown }).userAgentData;
  };
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: { keyCode?: number; isComposing?: boolean; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    shiftKey: opts.shiftKey ?? false,
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  if (opts.isComposing !== undefined) {
    Object.defineProperty(ev, 'isComposing', { value: opts.isComposing });
  }
  target.dispatchEvent(ev);
  return ev;
}

function dispatchTouch(
  target: EventTarget,
  type: 'touchstart' | 'touchmove',
  clientX: number,
  clientY: number,
): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'touches', {
    value: [{ clientX, clientY }],
  });
  target.dispatchEvent(ev);
  return ev;
}

function dispatchPointerEnter(target: HTMLElement, pointerType: 'touch' | 'mouse'): void {
  const ev = new MouseEvent('pointerover', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  target.dispatchEvent(ev);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

describe('Round 5 Global Modals & Primitives Boundaries', () => {
  let restoreViewport: (() => void) | null = null;
  const activeRoots: Array<ReturnType<typeof createRoot>> = [];
  const mountRoot = (el: HTMLElement) => {
    const r = createRoot(el);
    activeRoots.push(r);
    return r;
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    restoreViewport = mockViewport(1280, 'fine');
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });
    vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockResolvedValue({
      repoPath: '/Users/dev/cc-agent',
      configSource: undefined,
      sharedDirectories: [],
      includePatterns: [],
      setupCommands: [],
      setupHash: undefined,
      setupApproved: true,
    });
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
  });

  afterEach(() => {
    while (activeRoots.length > 0) {
      const r = activeRoots.pop()!;
      try {
        act(() => r.unmount());
      } catch {
        // already unmounted
      }
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
    restoreViewport?.();
    restoreViewport = null;
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
  });

  describe('ConfirmModal (ConfirmArm.tsx)', () => {
    it('keeps confirm-modal armed on Back stack while busy (re-arming pushState), then cancels cleanly on next popstate once idle', () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const onCancel = vi.fn();

      function ConfirmBusyHarness() {
        const [open, setOpen] = useState(true);
        const [busy, setBusy] = useState(true);
        return (
          <div>
            <button type="button" data-testid="set-idle" onClick={() => setBusy(false)}>
              set idle
            </button>
            <ConfirmModal
              open={open}
              title="撤销宿主机令牌？"
              description="撤销后该设备需重新配对。"
              confirmLabel="确认撤销"
              cancelLabel="取消"
              danger
              busy={busy}
              onCancel={() => {
                onCancel();
                setOpen(false);
              }}
              onConfirm={vi.fn()}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<ConfirmBusyHarness />));
      expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeTruthy();
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // While busy=true, popstate must return false, NOT call onCancel, and re-arm history sentinel via pushState
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onCancel).not.toHaveBeenCalled();
      expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeTruthy();
      expect(pushSpy).toHaveBeenCalledTimes(2);

      // Second busy popstate still absorbs Back and re-arms instead of draining the stack
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onCancel).not.toHaveBeenCalled();
      expect(pushSpy).toHaveBeenCalledTimes(3);

      // Once busy=false, the next popstate cleanly invokes onCancel and dismisses ConfirmModal
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="set-idle"]')!.click();
      });
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();
      expect(pushSpy).toHaveBeenCalledTimes(3);

      act(() => root.unmount());
    });

    it('exposes aria-busy, spinner, 处理中… label, disabled close button while busy, and guards Escape against defaultPrevented & IME 229', () => {
      const onCancel = vi.fn();
      const onConfirm = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const opener = document.createElement('button');
      opener.type = 'button';
      opener.textContent = '触发危险操作';
      container.appendChild(opener);
      opener.focus();

      const modalHost = document.createElement('div');
      container.appendChild(modalHost);
      const root = mountRoot(modalHost);

      act(() => {
        root.render(
          <ConfirmModal
            open
            title="删除 Worktree？"
            description="该操作不可恢复。"
            confirmLabel="永久删除"
            cancelLabel="取消"
            danger
            busy
            onCancel={onCancel}
            onConfirm={onConfirm}
          />,
        );
      });

      const backdrop = document.body.querySelector<HTMLElement>('.v3-confirm-modal-backdrop')!;
      const closeBtn = backdrop.querySelector<HTMLButtonElement>('.v3-modal-close-btn')!;
      const footButtons = Array.from(backdrop.querySelectorAll<HTMLButtonElement>('.v3-confirm-modal-foot button'));
      expect(footButtons).toHaveLength(2);
      const [cancelBtn, confirmBtn] = footButtons;

      expect(closeBtn.disabled).toBe(true);
      expect(cancelBtn!.disabled).toBe(true);
      expect(confirmBtn!.disabled).toBe(true);
      expect(confirmBtn!.getAttribute('aria-busy')).toBe('true');
      expect(confirmBtn!.querySelector('.cc-btn-spinner[aria-hidden="true"]')).toBeTruthy();
      expect(confirmBtn!.textContent).toContain('处理中…');
      expect(confirmBtn!.textContent).not.toContain('永久删除');

      // Backdrop click and Escape while busy must not cancel
      act(() => {
        backdrop.click();
      });
      expect(onCancel).not.toHaveBeenCalled();

      const busyEsc = dispatchKeyDown(window, 'Escape');
      expect(busyEsc.defaultPrevented).toBe(true);
      expect(onCancel).not.toHaveBeenCalled();

      // Switch to busy=false
      act(() => {
        root.render(
          <ConfirmModal
            open
            title="删除 Worktree？"
            description="该操作不可恢复。"
            confirmLabel="永久删除"
            cancelLabel="取消"
            danger
            busy={false}
            onCancel={onCancel}
            onConfirm={onConfirm}
          />,
        );
      });

      expect(closeBtn.disabled).toBe(false);
      expect(confirmBtn!.getAttribute('aria-busy')).toBeNull();
      expect(confirmBtn!.querySelector('.cc-btn-spinner')).toBeNull();
      expect(confirmBtn!.textContent).toContain('永久删除');

      // IME composition (isComposing and keyCode=229) must NOT trigger onCancel
      act(() => {
        dispatchKeyDown(window, 'Escape', { isComposing: true });
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(onCancel).not.toHaveBeenCalled();

      // Escape with defaultPrevented already set must NOT trigger onCancel
      const prePrevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      prePrevented.preventDefault();
      act(() => {
        window.dispatchEvent(prePrevented);
      });
      expect(onCancel).not.toHaveBeenCalled();

      // Normal Escape invokes onCancel and closing restores focus to opener
      act(() => {
        const normalEsc = dispatchKeyDown(window, 'Escape');
        expect(normalEsc.defaultPrevented).toBe(true);
      });
      expect(onCancel).toHaveBeenCalledTimes(1);

      act(() => {
        root.render(
          <ConfirmModal
            open={false}
            title="删除 Worktree？"
            description="该操作不可恢复。"
            onCancel={onCancel}
            onConfirm={onConfirm}
          />,
        );
      });
      expect(document.activeElement).toBe(opener);

      act(() => root.unmount());
    });
  });

  describe('SettingsModal + useModalFocus Layer-Scoped Escape, Back Stack & Controls', () => {
    it('dismisses higher overlays before either armed confirmation or a dirty channel form', () => {
      type Overlay = 'jump' | 'shortcuts' | 'confirm';
      const closeUpper = vi.fn();
      const closeLower = vi.fn();
      const remove = vi.fn();
      const host = makeHost();

      function StackedControls({ overlay }: { overlay?: Overlay }) {
        const lowerRef = useRef<HTMLElement | null>(null);
        const single = useConfirmArm(30_000);
        const keyed = useKeyedConfirmArm(30_000);
        useModalFocus({ open: true, containerRef: lowerRef, onClose: closeLower });
        return (
          <>
            <style>{[
              '.v3-jump-backdrop, .v3-shortcuts-backdrop { z-index: 142 }',
              '.v3-confirm-modal-backdrop { z-index: 152 }',
            ].join(' ')}</style>
            <JumpPaletteModal
              open={overlay === 'jump'}
              unifiedSessions={[]}
              onClose={closeUpper}
              onSelectSession={vi.fn()}
              onOpenNewTask={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenSecondaryView={vi.fn()}
              onToggleTheme={vi.fn()}
            />
            <ShortcutsHelpModal open={overlay === 'shortcuts'} onClose={closeUpper} />
            <ConfirmModal
              open={overlay === 'confirm'}
              title="上层确认"
              description="确认当前操作"
              onCancel={closeUpper}
              onConfirm={vi.fn()}
            />
            <section ref={lowerRef} className="v3-settings-backdrop" style={{ zIndex: 100 }}>
              <button
                type="button"
                data-arm="single"
                aria-pressed={single.armed}
                onClick={() => single.trigger(remove)}
              >
                删除
              </button>
              <button
                type="button"
                data-arm="keyed"
                aria-pressed={keyed.armedKey === 'channel'}
                onClick={() => keyed.trigger('channel', remove)}
              >
                删除渠道
              </button>
              <ModelChannelsPanel hosts={[host]} channels={[]} onChanged={vi.fn()} />
            </section>
          </>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const renderOverlay = (overlay?: Overlay) => act(() => root.render(<StackedControls overlay={overlay} />));
      const pressEscape = (target: EventTarget = window) => act(() => {
        dispatchKeyDown(target, 'Escape');
      });
      const channelDiscard = () => document.body.querySelector('[aria-label="放弃未保存的渠道修改？"]');
      renderOverlay();
      const singleButton = container.querySelector<HTMLButtonElement>('[data-arm="single"]')!;
      const keyedButton = container.querySelector<HTMLButtonElement>('[data-arm="keyed"]')!;
      const addChannel = Array.from(container.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('添加自定义渠道'),
      )!;
      act(() => addChannel.click());
      const name = container.querySelector<HTMLInputElement>('.v3-channel-form-card input[required]')!;
      act(() => {
        setInputValue(name, '未保存的渠道');
        singleButton.click();
        keyedButton.click();
      });

      for (const [index, overlay] of (['jump', 'shortcuts', 'confirm'] as const).entries()) {
        renderOverlay(overlay);
        expect(hasActiveConfirmArm()).toBe(false);
        if (overlay === 'shortcuts') {
          const search = container.querySelector<HTMLInputElement>('.v3-shortcuts-search-bar input')!;
          act(() => {
            search.focus();
            setInputValue(search, '快捷键');
          });
          pressEscape(search);
          expect(search.value).toBe('');
          expect(closeUpper).toHaveBeenCalledTimes(index);
        }
        pressEscape();
        expect(closeUpper).toHaveBeenCalledTimes(index + 1);
        expect(singleButton.getAttribute('aria-pressed')).toBe('true');
        expect(keyedButton.getAttribute('aria-pressed')).toBe('true');
        expect(container.contains(name)).toBe(true);
        expect(name.value).toBe('未保存的渠道');
        expect(channelDiscard()).toBeNull();
      }

      renderOverlay();
      act(() => {
        dispatchKeyDown(window, 'Escape', { isComposing: true });
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(singleButton.getAttribute('aria-pressed')).toBe('true');
      expect(keyedButton.getAttribute('aria-pressed')).toBe('true');
      pressEscape();
      expect(singleButton.getAttribute('aria-pressed')).toBe('false');
      expect(keyedButton.getAttribute('aria-pressed')).toBe('true');
      pressEscape();
      expect(keyedButton.getAttribute('aria-pressed')).toBe('false');

      const protocolSelect = container.querySelector<HTMLButtonElement>('[aria-label="上游接口协议"]')!;
      act(() => protocolSelect.click());
      expect(protocolSelect.getAttribute('aria-expanded')).toBe('true');
      pressEscape();
      expect(protocolSelect.getAttribute('aria-expanded')).toBe('false');
      expect(channelDiscard()).toBeNull();

      pressEscape();
      expect(channelDiscard()).toBeTruthy();
      expect(closeLower).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    });

    it('preserves settings-modal on mobile Back stack when dirty (opens discard ConfirmModal), remains Back-dismissible after 留在此页 & clean, and restores external trigger focus', async () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const onCloseSpy = vi.fn();

      function SettingsDirtyBackHost() {
        const [open, setOpen] = useState(false);
        const [tab, setTab] = useState<SettingsModalTab>('hosts');
        return (
          <div>
            <button type="button" data-testid="external-settings-trigger" onClick={() => setOpen(true)}>
              打开设置中心
            </button>
            <SettingsModal
              open={open}
              tab={tab}
              onTabChange={setTab}
              onClose={() => {
                onCloseSpy();
                setOpen(false);
              }}
              user={MOCK_USER}
              hosts={[makeHost()]}
              projects={[makeProject()]}
              modelCatalogs={[]}
              modelChannels={[]}
              modelsRefreshing={false}
              wsSnapshot={WS_CONNECTED}
              theme="light"
              themePreset="classic"
              onProbeWs={vi.fn()}
              onForceReconnectWs={vi.fn()}
              onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
              onRefreshModels={vi.fn().mockResolvedValue(undefined)}
              onUserUpdated={vi.fn()}
              onToggleTheme={vi.fn()}
              onSelectThemePreset={vi.fn()}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<SettingsDirtyBackHost />);
        await Promise.resolve();
      });

      const triggerBtn = container.querySelector<HTMLButtonElement>('[data-testid="external-settings-trigger"]')!;
      triggerBtn.focus();
      expect(document.activeElement).toBe(triggerBtn);

      await act(async () => {
        triggerBtn.click();
        await Promise.resolve();
      });
      expect(container.querySelector('.v3-modal-backdrop')).toBeTruthy();
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // Edit macOS default clone root input to mark SettingsPage dirty -> hasUnsavedChanges = true
      const macInput = Array.from(container.querySelectorAll<HTMLInputElement>('input.cc-input')).find(
        (el) => el.value === '~/githome',
      )!;
      expect(macInput).toBeTruthy();
      await act(async () => {
        setInputValue(macInput, '~/workspace-dirty');
        await Promise.resolve();
      });

      // Mobile Back swipe while dirty -> returns false (keeps settings-modal on Back stack & re-arms pushState) and opens discard ConfirmModal
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        await Promise.resolve();
      });
      expect(onCloseSpy).not.toHaveBeenCalled();
      expect(pushSpy).toHaveBeenCalledTimes(2);
      const discardDialog = document.body.querySelector('.v3-confirm-modal-backdrop');
      expect(discardDialog).toBeTruthy();
      expect(discardDialog?.textContent).toContain('放弃当前未保存的设置？');

      // Click 留在此页 to cancel discard: ConfirmModal closes, SettingsModal stays open
      const stayBtn = Array.from(discardDialog!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('留在此页'),
      )!;
      expect(stayBtn).toBeTruthy();
      await act(async () => {
        stayBtn.click();
        await Promise.resolve();
      });
      expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();
      expect(container.querySelector('.v3-modal-backdrop')).toBeTruthy();

      // Revert input back to clean value so hasUnsavedChanges = false
      await act(async () => {
        setInputValue(macInput, '~/githome');
        await Promise.resolve();
      });

      // Next mobile Back swipe cleanly closes SettingsModal because 'settings-modal' stayed armed on Back stack!
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        await Promise.resolve();
      });
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.v3-modal-backdrop')).toBeNull();
      // Final close restores focus all the way back to the original external trigger button
      expect(document.activeElement).toBe(triggerBtn);

      act(() => root.unmount());
    });

    it('yields Escape cleanly BEFORE preventDefault to .cc-disabled-touch-tip and .v3-channel-form-card inside SettingsModal, while a higher z-index 150 useModalFocus modal still closes cleanly on Escape', async () => {
      const onCloseSettings = vi.fn();
      const onCloseHigher = vi.fn();

      // Part A: DisabledHint (.cc-disabled-touch-tip) inside SettingsModal
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const offlineHost = makeHost({ id: 'h_off', name: 'offline-box', online: false });

      await act(async () => {
        root.render(
          <SettingsModal
            open
            tab="models"
            onTabChange={vi.fn()}
            onClose={onCloseSettings}
            user={MOCK_USER}
            hosts={[offlineHost]}
            modelCatalogs={[makeCatalog({ hostId: 'h_off', harness: 'codex' })]}
            modelChannels={[]}
            modelsRefreshing={false}
            wsSnapshot={WS_CONNECTED}
            theme="light"
            themePreset="classic"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
            onRefreshModels={vi.fn().mockResolvedValue(undefined)}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={vi.fn()}
          />,
        );
        await Promise.resolve();
      });

      // Switch to 主机模型目录 subtab and tap DisabledHint wrap to mount .cc-disabled-touch-tip
      const catalogsTab = container.querySelector<HTMLButtonElement>('#cc-models-tab-catalogs')!;
      act(() => catalogsTab.click());

      const hintWrap = container.querySelector<HTMLElement>('.cc-disabled-hint-wrap')!;
      expect(hintWrap).toBeTruthy();
      act(() => hintWrap.click());
      expect(container.querySelector('.cc-disabled-touch-tip')).toBeTruthy();

      // First Escape: SettingsModal's useModalFocus yields BEFORE preventDefault -> DisabledHint handles & dismisses tip; SettingsModal stays open
      act(() => {
        const esc1 = dispatchKeyDown(window, 'Escape');
        expect(esc1.defaultPrevented).toBe(true);
      });
      expect(container.querySelector('.cc-disabled-touch-tip')).toBeNull();
      expect(onCloseSettings).not.toHaveBeenCalled();

      // Part B: Real .v3-channel-form-card inside SettingsModal (models -> channels subtab)
      const channelsTab = container.querySelector<HTMLButtonElement>('#cc-models-tab-channels')!;
      act(() => channelsTab.click());

      const addChannelBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('添加自定义渠道'),
      )!;
      expect(addChannelBtn).toBeTruthy();
      act(() => addChannelBtn.click());
      const channelForm = container.querySelector<HTMLElement>('.v3-channel-form-card')!;
      expect(channelForm).toBeTruthy();

      // Tab trap stays active inside SettingsModal even while focus is inside .v3-channel-form-card (useModalFocus.ts !container.contains(childPop) fix)
      const formFocusables = Array.from(
        container.querySelectorAll<HTMLElement>(
          '.v3-modal-card button:not([disabled]), .v3-modal-card input:not([disabled]):not([type="hidden"]), .v3-modal-card select:not([disabled]), .v3-modal-card textarea:not([disabled])',
        ),
      );
      const lastInModal = formFocusables[formFocusables.length - 1]!;
      expect(channelForm.contains(lastInModal)).toBe(true);
      lastInModal.focus();
      act(() => {
        const tabEv = dispatchKeyDown(window, 'Tab');
        expect(tabEv.defaultPrevented).toBe(true);
      });
      expect(document.activeElement).toBe(formFocusables[0]);

      // Escape yields from SettingsModal's useModalFocus BEFORE preventDefault so ModelChannelsPanel closes the channel form while SettingsModal stays open
      act(() => {
        const escForm = dispatchKeyDown(window, 'Escape');
        expect(escForm.defaultPrevented).toBe(true);
      });
      expect(container.querySelector('.v3-channel-form-card')).toBeNull();
      expect(onCloseSettings).not.toHaveBeenCalled();

      // Part C: Higher stacked useModalFocus modal (z-index: 150) opened ABOVE SettingsModal while .v3-channel-form-card is mounted inside SettingsModal
      function StackedOverSettingsHarness() {
        const [higherOpen, setHigherOpen] = useState(true);
        const higherCardRef = useRef<HTMLDivElement | null>(null);
        useModalFocus({
          open: higherOpen,
          containerRef: higherCardRef,
          onClose: () => {
            onCloseHigher();
            setHigherOpen(false);
          },
        });
        return (
          <>
            <SettingsModal
              open
              tab="models"
              onTabChange={vi.fn()}
              onClose={onCloseSettings}
              user={MOCK_USER}
              hosts={[offlineHost]}
              modelCatalogs={[]}
              modelChannels={[]}
              modelsRefreshing={false}
              wsSnapshot={WS_CONNECTED}
              theme="light"
              themePreset="classic"
              onProbeWs={vi.fn()}
              onForceReconnectWs={vi.fn()}
              onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
              onRefreshModels={vi.fn().mockResolvedValue(undefined)}
              onUserUpdated={vi.fn()}
              onToggleTheme={vi.fn()}
              onSelectThemePreset={vi.fn()}
            />
            {higherOpen && (
              <div
                role="dialog"
                aria-modal="true"
                aria-label="上层叠加弹窗"
                className="v3-modal-backdrop"
                style={{ zIndex: 150 }}
              >
                <div ref={higherCardRef} tabIndex={-1} className="v3-modal-card">
                  <button type="button">上层按钮</button>
                </div>
              </div>
            )}
          </>
        );
      }

      await act(async () => {
        root.render(<StackedOverSettingsHarness />);
        await Promise.resolve();
      });

      // Set SettingsModal's backdrop z-index lower (100) and mount a .v3-channel-form-card inside SettingsModal's card
      const settingsBackdrop = container.querySelector<HTMLElement>('[aria-label="设置与宿主机控制"]')!;
      settingsBackdrop.style.zIndex = '100';
      const embeddedFormCard = document.createElement('div');
      embeddedFormCard.className = 'v3-channel-form-card';
      settingsBackdrop.querySelector('.v3-settings-content')!.appendChild(embeddedFormCard);

      expect(container.querySelector('[aria-label="上层叠加弹窗"]')).toBeTruthy();
      expect(settingsBackdrop.querySelector('.v3-channel-form-card')).toBeTruthy();

      // Escape must STILL close the higher z-index: 150 useModalFocus modal cleanly (not blocked by lower layer's .v3-channel-form-card)
      act(() => {
        const escTop = dispatchKeyDown(window, 'Escape');
        expect(escTop.defaultPrevented).toBe(true);
      });
      expect(onCloseHigher).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[aria-label="上层叠加弹窗"]')).toBeNull();
      expect(onCloseSettings).not.toHaveBeenCalled();

      act(() => root.unmount());
    });

    it('allows mobile horizontal touch swipe on .cc-settings-subtabs, supports ArrowDown/Up/Left/Right on theme radiogroup, localizes wtError via formatUiError, and enforces DisabledHint data-tip XOR title on catalog refresh buttons', async () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const onSelectThemePreset = vi.fn();
      vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockRejectedValue(new ApiError(503, 'Host offline'));

      const offlineHost = makeHost({ id: 'h_off', name: 'dev-offline', online: false });
      const onlineHost = makeHost({ id: 'h_on', name: 'dev-online', online: true });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // 1. Mobile horizontal swipe on .cc-settings-subtabs (models tab) + offline/online catalog DisabledHint XOR title
      await act(async () => {
        root.render(
          <SettingsModal
            open
            tab="models"
            onTabChange={vi.fn()}
            onClose={vi.fn()}
            user={MOCK_USER}
            hosts={[offlineHost]}
            projects={[makeProject({ hostId: 'h_off' })]}
            modelCatalogs={[makeCatalog({ hostId: 'h_off', harness: 'codex' })]}
            modelChannels={[]}
            modelsRefreshing={false}
            wsSnapshot={WS_CONNECTED}
            theme="light"
            themePreset="classic"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
            onRefreshModels={vi.fn().mockResolvedValue(undefined)}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={onSelectThemePreset}
          />,
        );
        await Promise.resolve();
      });

      const subtabs = container.querySelector<HTMLElement>('.cc-settings-subtabs')!;
      expect(subtabs).toBeTruthy();
      Object.defineProperty(subtabs, 'scrollWidth', { configurable: true, value: 460 });
      Object.defineProperty(subtabs, 'clientWidth', { configurable: true, value: 320 });
      Object.defineProperty(subtabs, 'scrollLeft', { configurable: true, writable: true, value: 40 });

      const firstSubtab = subtabs.querySelector<HTMLButtonElement>('.cc-settings-subtab')!;
      dispatchTouch(firstSubtab, 'touchstart', 200, 120);
      const horizMove = dispatchTouch(firstSubtab, 'touchmove', 160, 122);
      expect(horizMove.defaultPrevented).toBe(false);

      // Non-scrollable modal header drag is still blocked from leaking to background
      const modalHead = container.querySelector<HTMLElement>('.v3-modal-head')!;
      dispatchTouch(modalHead, 'touchstart', 100, 40);
      const headMove = dispatchTouch(modalHead, 'touchmove', 100, 80);
      expect(headMove.defaultPrevented).toBe(true);

      // Switch to 主机模型目录 subtab: both global & offline-row refresh buttons wrap in DisabledHint and obey data-tip XOR title
      act(() => {
        container.querySelector<HTMLButtonElement>('#cc-models-tab-catalogs')!.click();
      });
      const allHintWraps = Array.from(container.querySelectorAll<HTMLElement>('.cc-disabled-hint-wrap'));
      expect(allHintWraps.length).toBe(2);
      for (const wrap of allHintWraps) {
        expect(wrap.getAttribute('data-tip')).toBeTruthy();
        expect(wrap.hasAttribute('title')).toBe(false);
        const btn = wrap.querySelector<HTMLButtonElement>('button')!;
        expect(btn.disabled).toBe(true);
        expect(btn.hasAttribute('title')).toBe(false);
        expect(btn.hasAttribute('data-tip')).toBe(false);
      }

      // When host is online, per-row refresh button is NOT wrapped in DisabledHint and uses title only (data-tip XOR title)
      await act(async () => {
        root.render(
          <SettingsModal
            open
            tab="models"
            onTabChange={vi.fn()}
            onClose={vi.fn()}
            user={MOCK_USER}
            hosts={[onlineHost]}
            projects={[makeProject({ hostId: 'h_on' })]}
            modelCatalogs={[makeCatalog({ hostId: 'h_on', harness: 'codex' })]}
            modelChannels={[]}
            modelsRefreshing={false}
            wsSnapshot={WS_CONNECTED}
            theme="light"
            themePreset="classic"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
            onRefreshModels={vi.fn().mockResolvedValue(undefined)}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={onSelectThemePreset}
          />,
        );
        await Promise.resolve();
      });
      expect(container.querySelectorAll('.cc-disabled-hint-wrap')).toHaveLength(0);
      const onlineRowRefreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-catalog-row button.cc-mini-btn'))[0]!;
      expect(onlineRowRefreshBtn.disabled).toBe(false);
      expect(onlineRowRefreshBtn.getAttribute('title')).toContain('单独刷新 dev-online');
      expect(onlineRowRefreshBtn.hasAttribute('data-tip')).toBe(false);

      // Assert data-tip XOR title globally across all rendered elements
      for (const el of Array.from(container.querySelectorAll<HTMLElement>('[data-tip], [title]'))) {
        expect(Boolean(el.hasAttribute('data-tip') && el.hasAttribute('title'))).toBe(false);
      }

      // 2. Theme role="radiogroup" ArrowDown / ArrowUp / ArrowRight / ArrowLeft keyboard navigation
      await act(async () => {
        root.render(
          <SettingsModal
            open
            tab="appearance"
            onTabChange={vi.fn()}
            onClose={vi.fn()}
            user={MOCK_USER}
            hosts={[onlineHost]}
            projects={[makeProject({ hostId: 'h_on' })]}
            modelCatalogs={[]}
            modelChannels={[]}
            modelsRefreshing={false}
            wsSnapshot={WS_CONNECTED}
            theme="light"
            themePreset="classic"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
            onRefreshModels={vi.fn().mockResolvedValue(undefined)}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={onSelectThemePreset}
          />,
        );
        await Promise.resolve();
      });

      const radioGroup = container.querySelector<HTMLElement>('[role="radiogroup"]')!;
      const cards = Array.from(radioGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
      expect(cards).toHaveLength(3);

      cards[0]!.focus();
      act(() => {
        dispatchKeyDown(cards[0]!, 'ArrowDown');
      });
      expect(document.activeElement).toBe(cards[1]);
      expect(onSelectThemePreset).toHaveBeenLastCalledWith('song_zen');

      act(() => {
        dispatchKeyDown(cards[1]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(cards[2]);
      expect(onSelectThemePreset).toHaveBeenLastCalledWith('monochrome');

      act(() => {
        dispatchKeyDown(cards[2]!, 'ArrowUp');
      });
      expect(document.activeElement).toBe(cards[1]);
      expect(onSelectThemePreset).toHaveBeenLastCalledWith('song_zen');

      act(() => {
        dispatchKeyDown(cards[1]!, 'ArrowLeft');
      });
      expect(document.activeElement).toBe(cards[0]);
      expect(onSelectThemePreset).toHaveBeenLastCalledWith('classic');

      // IME 229 ArrowDown is ignored
      const callCountBeforeIme = onSelectThemePreset.mock.calls.length;
      act(() => {
        dispatchKeyDown(cards[0]!, 'ArrowDown', { keyCode: 229 });
      });
      expect(onSelectThemePreset).toHaveBeenCalledTimes(callCountBeforeIme);

      // 3. wtError localizes via formatUiError on hosts tab
      await act(async () => {
        root.render(
          <SettingsModal
            open
            tab="hosts"
            onTabChange={vi.fn()}
            onClose={vi.fn()}
            user={MOCK_USER}
            hosts={[offlineHost]}
            projects={[makeProject({ hostId: 'h_off' })]}
            modelCatalogs={[]}
            modelChannels={[]}
            modelsRefreshing={false}
            wsSnapshot={WS_CONNECTED}
            theme="light"
            themePreset="classic"
            onProbeWs={vi.fn()}
            onForceReconnectWs={vi.fn()}
            onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
            onRefreshModels={vi.fn().mockResolvedValue(undefined)}
            onUserUpdated={vi.fn()}
            onToggleTheme={vi.fn()}
            onSelectThemePreset={onSelectThemePreset}
          />,
        );
        await Promise.resolve();
      });

      const wtDisclosureBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-settings-disclosure-head')).find(
        (b) => b.textContent?.includes('Worktree'),
      )!;
      await act(async () => {
        wtDisclosureBtn.click();
        await Promise.resolve();
      });

      const alertEl = container.querySelector('[role="alert"]');
      expect(alertEl?.textContent).toContain('目标宿主机当前离线，请恢复连接后再试');
      expect(alertEl?.textContent).not.toContain('Host offline');

      // Drain mobile Back stack cleanly before unmount
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      act(() => root.unmount());
    });
  });

  describe('JumpPaletteModal Focus, Escape, OS Adaptation & ARIA (JumpPaletteModal.tsx)', () => {
    it('handles capture-phase Escape (IME-guarded, first Escape clears query & keeps input focus, second closes & restores opener)', () => {
      vi.useFakeTimers();
      const onCloseSpy = vi.fn();
      const outerKeySpy = vi.fn();
      window.addEventListener('keydown', outerKeySpy);

      function JumpHarness() {
        const [open, setOpen] = useState(false);
        return (
          <div>
            <button type="button" data-testid="jump-opener" onClick={() => setOpen(true)}>
              打开跳转面板
            </button>
            <JumpPaletteModal
              open={open}
              unifiedSessions={[makeSession()]}
              onClose={() => {
                onCloseSpy();
                setOpen(false);
              }}
              onSelectSession={vi.fn()}
              onOpenNewTask={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenSecondaryView={vi.fn()}
              onToggleTheme={vi.fn()}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<JumpHarness />));
      const opener = container.querySelector<HTMLButtonElement>('[data-testid="jump-opener"]')!;
      opener.focus();

      act(() => {
        opener.click();
      });
      act(() => {
        vi.advanceTimersByTime(20);
      });

      const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      expect(document.activeElement).toBe(input);

      act(() => {
        setInputValue(input, '设置');
      });
      expect(input.value).toBe('设置');

      // IME composing Escape (both isComposing and keyCode=229) must NOT clear query or close
      act(() => {
        dispatchKeyDown(window, 'Escape', { isComposing: true });
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(input.value).toBe('设置');
      expect(onCloseSpy).not.toHaveBeenCalled();

      // First real Escape clears non-empty query, keeps input focused, stops propagation (capture phase)
      outerKeySpy.mockClear();
      act(() => {
        const esc1 = dispatchKeyDown(window, 'Escape');
        expect(esc1.defaultPrevented).toBe(true);
      });
      expect(input.value).toBe('');
      expect(document.activeElement).toBe(input);
      expect(onCloseSpy).not.toHaveBeenCalled();
      expect(outerKeySpy).not.toHaveBeenCalled();

      // Second Escape closes modal and restores focus cleanly to opener
      act(() => {
        const esc2 = dispatchKeyDown(window, 'Escape');
        expect(esc2.defaultPrevented).toBe(true);
      });
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.v3-jump-backdrop')).toBeNull();
      expect(document.activeElement).toBe(opener);

      window.removeEventListener('keydown', outerKeySpy);
      act(() => root.unmount());
    });

    it('searches branch and host identities and selects the correct same-title session', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onSelectSession = vi.fn();
      act(() => root.render(
        <JumpPaletteModal
          open
          hosts={[{ id: 'host_1', name: 'MAC-DEV' }, { id: 'host_2', name: 'DESKTOP-LONG-NAME' }]}
          unifiedSessions={[
            makeSession({ title: '合并前检查', subtitle: 'feature/main' }),
            makeSession({ id: 't_2', key: 'task:t_2', hostId: 'host_2', title: '合并前检查', subtitle: 'fix/sidebar-filter' }),
          ]}
          onClose={vi.fn()}
          onSelectSession={onSelectSession}
          onOpenNewTask={vi.fn()}
          onOpenSettings={vi.fn()}
          onOpenSecondaryView={vi.fn()}
          onToggleTheme={vi.fn()}
        />,
      ));
      const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      for (const term of ['fix/sidebar-filter', 'DESKTOP-LONG-NAME']) {
        act(() => setInputValue(input, term));
        const matches = [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')]
          .filter((option) => option.textContent?.includes('合并前检查'));
        expect(matches).toHaveLength(1);
        expect(matches[0]?.textContent).toContain('DESKTOP-LONG-NAME');
      }
      act(() => {
        [...container.querySelectorAll<HTMLButtonElement>('button[role="option"]')]
          .find((option) => option.textContent?.includes('合并前检查'))!.click();
      });
      expect(onSelectSession).toHaveBeenCalledExactlyOnceWith({ kind: 'task', id: 't_2' });
    });

    it('restores focus to opener inside underlying topmost remaining dialog on cancel, and never steals focus when launching a new modal (Settings / ShortcutsHelp)', async () => {
      vi.useFakeTimers();

      function StackedJumpHarness() {
        const [settingsOpen, setSettingsOpen] = useState(true);
        const [jumpOpen, setJumpOpen] = useState(false);
        const [shortcutsOpen, setShortcutsOpen] = useState(false);
        const shortcutsInputRef = useRef<HTMLInputElement | null>(null);

        return (
          <div>
            <button type="button" data-testid="page-opener" onClick={() => setJumpOpen(true)}>
              页面入口
            </button>
            <SettingsModal
              open={settingsOpen}
              tab="appearance"
              onTabChange={vi.fn()}
              onClose={() => setSettingsOpen(false)}
              user={MOCK_USER}
              hosts={[]}
              modelCatalogs={[]}
              modelChannels={[]}
              modelsRefreshing={false}
              wsSnapshot={WS_CONNECTED}
              theme="light"
              themePreset="classic"
              onProbeWs={vi.fn()}
              onForceReconnectWs={vi.fn()}
              onRefreshHosts={vi.fn().mockResolvedValue(undefined)}
              onRefreshModels={vi.fn().mockResolvedValue(undefined)}
              onUserUpdated={vi.fn()}
              onToggleTheme={vi.fn()}
              onSelectThemePreset={vi.fn()}
            />
            <JumpPaletteModal
              open={jumpOpen}
              unifiedSessions={[]}
              onClose={() => setJumpOpen(false)}
              onSelectSession={vi.fn()}
              onOpenNewTask={vi.fn()}
              onOpenSettings={() => {
                setSettingsOpen(true);
              }}
              onOpenShortcutsHelp={() => {
                setShortcutsOpen(true);
                queueMicrotask(() => shortcutsInputRef.current?.focus());
              }}
              onOpenSecondaryView={vi.fn()}
              onToggleTheme={vi.fn()}
            />
            {shortcutsOpen && (
              <div role="dialog" aria-modal="true" aria-label="快捷键速查" className="v3-modal-backdrop v3-shortcuts-backdrop">
                <div className="v3-modal-card">
                  <input ref={shortcutsInputRef} data-testid="shortcuts-search" aria-label="搜索快捷键" />
                </div>
              </div>
            )}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<StackedJumpHarness />);
        await Promise.resolve();
      });

      // Scenario A: Focus an opener inside underlying SettingsModal [role="dialog"], open JumpPalette stacked above it, cancel JumpPalette -> focus returns inside SettingsModal (NOT document.body)
      const settingsNavBtn = container.querySelector<HTMLButtonElement>('.cc-settings-nav-item.active')!;
      settingsNavBtn.focus();
      expect(document.activeElement).toBe(settingsNavBtn);

      // Trigger JumpPalette while focus is on settingsNavBtn inside SettingsModal
      const pageOpener = container.querySelector<HTMLButtonElement>('[data-testid="page-opener"]')!;
      act(() => {
        // Dispatch click directly without moving focus away from settingsNavBtn
        pageOpener.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      act(() => {
        vi.advanceTimersByTime(20);
      });
      expect(container.querySelector('.v3-jump-backdrop')).toBeTruthy();

      // Cancel JumpPalette with Escape
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.v3-jump-backdrop')).toBeNull();
      expect(container.querySelector('[aria-label="设置与宿主机控制"]')).toBeTruthy();
      expect(document.activeElement).toBe(settingsNavBtn);

      // Scenario B: Close SettingsModal, focus pageOpener, open JumpPalette, run onOpenShortcutsHelp -> focus moves to new dialog and is NOT stolen back to pageOpener
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('[aria-label="设置与宿主机控制"]')).toBeNull();

      pageOpener.focus();
      expect(document.activeElement).toBe(pageOpener);
      act(() => {
        pageOpener.click();
      });
      act(() => {
        vi.advanceTimersByTime(20);
      });

      const combo = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      act(() => {
        setInputValue(combo, '>快捷键');
      });
      const shortcutsRow = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('打开快捷键与触发器速查表'),
      )!;
      expect(shortcutsRow).toBeTruthy();

      await act(async () => {
        shortcutsRow.click();
        await Promise.resolve();
      });

      const shortcutsSearch = container.querySelector<HTMLInputElement>('[data-testid="shortcuts-search"]')!;
      expect(shortcutsSearch).toBeTruthy();
      expect(document.activeElement).toBe(shortcutsSearch);
      expect(document.activeElement).not.toBe(pageOpener);

      // Scenario C: Also verify onOpenSettings transfers focus without JumpPalette stealing it back
      const externalOpener2 = document.createElement('button');
      externalOpener2.type = 'button';
      document.body.appendChild(externalOpener2);

      function SettingsLaunchHarness() {
        const [jumpOpen, setJumpOpen] = useState(true);
        const [settingsOpen, setSettingsOpen] = useState(false);
        return (
          <>
            <JumpPaletteModal
              open={jumpOpen}
              unifiedSessions={[]}
              onClose={() => setJumpOpen(false)}
              onSelectSession={vi.fn()}
              onOpenNewTask={vi.fn()}
              onOpenSettings={() => setSettingsOpen(true)}
              onOpenSecondaryView={vi.fn()}
              onToggleTheme={vi.fn()}
            />
            {settingsOpen && (
              <div role="dialog" aria-modal="true" aria-label="新打开设置弹窗" className="v3-modal-backdrop">
                <button type="button" data-testid="new-settings-focus" autoFocus>
                  设置内按钮
                </button>
              </div>
            )}
          </>
        );
      }

      const container2 = document.createElement('div');
      document.body.appendChild(container2);
      const root2 = mountRoot(container2);
      externalOpener2.focus();

      act(() => {
        root2.render(<SettingsLaunchHarness />);
      });
      act(() => {
        vi.advanceTimersByTime(20);
      });
      const combo2 = container2.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      act(() => {
        setInputValue(combo2, '>打开设置');
      });
      const settingsRow = Array.from(container2.querySelectorAll<HTMLButtonElement>('[role="option"]')).find((el) =>
        el.textContent?.includes('打开设置与宿主机弹窗'),
      )!;
      expect(settingsRow).toBeTruthy();
      act(() => {
        settingsRow.click();
      });
      expect(container2.querySelector('[aria-label="新打开设置弹窗"]')).toBeTruthy();
      expect(document.activeElement).not.toBe(externalOpener2);

      act(() => {
        root2.unmount();
        root.unmount();
      });
    });

    it('matches Ctrl shortcuts and renders Enter keycap on Windows/Linux, and exposes compliant combobox/listbox direct-child ARIA', () => {
      const restorePlatform = mockNavigatorPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      try {
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);

        act(() => {
          root.render(
            <JumpPaletteModal
              open
              unifiedSessions={[makeSession()]}
              onClose={vi.fn()}
              onSelectSession={vi.fn()}
              onStartSessionWithPrompt={vi.fn()}
              onOpenNewTask={vi.fn()}
              onOpenSettings={vi.fn()}
              onOpenSecondaryView={vi.fn()}
              onToggleSidebar={vi.fn()}
              onToggleTheme={vi.fn()}
            />,
          );
        });

        const input = container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
        expect(input.getAttribute('aria-label')).toBe('搜索会话、文件或命令');
        expect(input.getAttribute('aria-controls')).toBe('cc-jump-listbox');

        const listbox = container.querySelector<HTMLElement>('#cc-jump-listbox[role="listbox"]')!;
        expect(listbox).toBeTruthy();
        const directChildren = Array.from(listbox.children);
        expect(directChildren.length).toBeGreaterThan(0);
        // Every direct child of #cc-jump-listbox MUST be either role="option" or role="presentation" section header
        const optionCount = directChildren.filter((el) => el.getAttribute('role') === 'option').length;
        const headerCount = directChildren.filter((el) => el.getAttribute('role') === 'presentation').length;
        expect(optionCount).toBeGreaterThan(0);
        expect(headerCount).toBeGreaterThan(0);
        expect(optionCount + headerCount).toBe(directChildren.length);

        // Search "Ctrl" on Windows/Linux -> matches actions whose hints normalize to Ctrl+...
        act(() => {
          setInputValue(input, 'ctrl');
        });
        const matchedOptions = Array.from(listbox.querySelectorAll<HTMLButtonElement>(':scope > [role="option"]'));
        expect(matchedOptions.some((el) => el.textContent?.includes('打开设置与宿主机弹窗') && el.textContent?.includes('Ctrl+,'))).toBe(true);
        expect(matchedOptions.some((el) => el.textContent?.includes('展开 / 收起左侧会话栏') && el.textContent?.includes('Ctrl+B'))).toBe(true);

        // Create-session row keycap renders "Enter" via formatShortcutForOs('⏎')
        const createRow = matchedOptions.find((el) => el.textContent?.includes('以「ctrl」新建会话'))!;
        expect(createRow).toBeTruthy();
        expect(createRow.querySelector('.v3-kbd')?.textContent).toBe('Enter');

        act(() => root.unmount());
      } finally {
        restorePlatform();
      }
    });
  });

  describe('DisabledHint & StudioSelect (primitives.tsx)', () => {
    it('DisabledHint clamps strictly inside a 308px transformed containing block on 390px mobile, yields Escape without closing parent modal, and auto-dismisses on scroll out of view', () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse', 844);
      const onParentModalClose = vi.fn();

      let wrapRect = makeRect(262, 180, 40, 32);
      const sidebarRect = makeRect(0, 0, 308, 844);
      const tipRect = makeRect(0, 0, 236, 36);

      function SidebarDisabledHintHarness() {
        const modalCardRef = useRef<HTMLDivElement | null>(null);
        useModalFocus({
          open: true,
          containerRef: modalCardRef,
          onClose: onParentModalClose,
        });
        return (
          <div className="v3-modal-backdrop" role="dialog" aria-modal="true">
            <div ref={modalCardRef} tabIndex={-1} className="v3-modal-card">
              <aside className="v3-sidebar" style={{ transform: 'translateX(0px)' }}>
                <DisabledHint disabled reason="宿主机当前离线，请重连后再触发实时同步操作">
                  <button type="button" disabled>
                    同步
                  </button>
                </DisabledHint>
              </aside>
            </div>
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => root.render(<SidebarDisabledHintHarness />));

      const sidebar = container.querySelector<HTMLElement>('.v3-sidebar')!;
      const wrap = container.querySelector<HTMLElement>('.cc-disabled-hint-wrap')!;

      const origGetRect = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
        if (this === sidebar) return sidebarRect;
        if (this === wrap) return wrapRect;
        if (this.classList.contains('cc-disabled-touch-tip')) return tipRect;
        return origGetRect.call(this);
      });

      // Click DisabledHint wrap -> .cc-disabled-touch-tip.is-fixed-clamped renders as DOM child with data-escape-trap="true"
      act(() => {
        wrap.click();
      });

      const tip = wrap.querySelector<HTMLElement>(':scope > .cc-disabled-touch-tip.is-fixed-clamped')!;
      expect(tip).toBeTruthy();
      expect(tip.getAttribute('data-escape-trap')).toBe('true');
      expect(tip.getAttribute('role')).toBe('status');

      const leftPx = Number.parseFloat(tip.style.left);
      const topPx = Number.parseFloat(tip.style.top);
      const maxWidthPx = Number.parseFloat(tip.style.maxWidth);
      expect(Number.isFinite(leftPx)).toBe(true);
      expect(Number.isFinite(topPx)).toBe(true);
      expect(Number.isFinite(maxWidthPx)).toBe(true);
      // Zero horizontal overflow past 308px sidebar containing block (8px margin on both sides)
      expect(leftPx).toBeGreaterThanOrEqual(8);
      expect(maxWidthPx).toBeLessThanOrEqual(308 - 16);
      expect(leftPx + Math.min(tipRect.width, maxWidthPx)).toBeLessThanOrEqual(308 - 8);
      expect(topPx).toBeGreaterThanOrEqual(8);
      expect(topPx + tipRect.height).toBeLessThanOrEqual(844 - 8);

      // IME 229 Escape must NOT dismiss DisabledHint or close parent modal
      act(() => {
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
        dispatchKeyDown(window, 'Escape', { isComposing: true });
      });
      expect(wrap.querySelector('.cc-disabled-touch-tip')).toBeTruthy();
      expect(onParentModalClose).not.toHaveBeenCalled();

      // Escape dismisses DisabledHint WITHOUT closing parent useModalFocus modal
      act(() => {
        const esc = dispatchKeyDown(window, 'Escape');
        expect(esc.defaultPrevented).toBe(true);
      });
      expect(wrap.querySelector('.cc-disabled-touch-tip')).toBeNull();
      expect(onParentModalClose).not.toHaveBeenCalled();

      // Re-open tooltip, move anchor out of visible bounds and fire scroll -> auto-dismisses cleanly
      act(() => {
        wrap.click();
      });
      expect(wrap.querySelector('.cc-disabled-touch-tip')).toBeTruthy();

      wrapRect = makeRect(262, -60, 40, 32);
      act(() => {
        window.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(wrap.querySelector('.cc-disabled-touch-tip')).toBeNull();

      act(() => root.unmount());
    });

    it('StudioSelect separates searchable combobox from listbox direct options, clamps maxHeight inside tight virtual keyboard space, and ignores touch pointerEnter while honoring mouse pointerEnter', () => {
      restoreViewport?.();
      restoreViewport = mockViewport(375, 'coarse', 667);
      // Tight virtual keyboard visualViewport height = 112px (< 140px old floor!)
      const restoreVV = mockVisualViewport({ width: 375, height: 112, offsetLeft: 0, offsetTop: 0, scale: 1 });

      try {
        const onChange = vi.fn();
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);

        act(() => {
          root.render(
            <StudioSelect
              ariaLabel="选择模型"
              searchable
              value="m1"
              onChange={onChange}
              options={[
                { value: 'm1', label: 'GPT-5.4', group: 'OpenAI' },
                { value: 'm2', label: 'Claude Opus 4.6', group: 'Anthropic' },
                { value: 'm3', label: 'Gemini 3.1 Pro', group: 'Google' },
              ]}
            />,
          );
        });

        const trigger = container.querySelector<HTMLButtonElement>('button.cc-studio-select')!;
        const origGetRect = HTMLElement.prototype.getBoundingClientRect;
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
          if (this === trigger) return makeRect(16, 44, 224, 32);
          return origGetRect.call(this);
        });

        act(() => {
          trigger.click();
        });

        const menu = document.body.querySelector<HTMLElement>('.cc-studio-select-menu.is-searchable')!;
        expect(menu).toBeTruthy();
        // Outer menu MUST NOT carry role="listbox" when searchable
        expect(menu.getAttribute('role')).toBeNull();

        const list = menu.querySelector<HTMLElement>('.cc-studio-select-list')!;
        expect(list).toBeTruthy();
        expect(list.getAttribute('role')).toBe('listbox');
        const listId = list.getAttribute('id')!;
        expect(listId).toBeTruthy();

        const searchInput = menu.querySelector<HTMLInputElement>('.cc-studio-select-search-input')!;
        expect(searchInput.getAttribute('role')).toBe('combobox');
        expect(searchInput.getAttribute('aria-controls')).toBe(listId);
        expect(searchInput.getAttribute('aria-activedescendant')).toBe(`${listId}-opt-0`);
        // Search input is NOT inside role="listbox"
        expect(list.contains(searchInput)).toBe(false);

        // Options and group headers are direct children of role="listbox"
        const listDirectChildren = Array.from(list.children);
        const directOptions = listDirectChildren.filter((el) => el.getAttribute('role') === 'option') as HTMLButtonElement[];
        const directGroups = listDirectChildren.filter((el) => el.getAttribute('role') === 'presentation');
        expect(directOptions).toHaveLength(3);
        expect(directGroups).toHaveLength(3);
        expect(directOptions.length + directGroups.length).toBe(listDirectChildren.length);

        // Tight virtual keyboard space: maxHeight clamps strictly inside 112px visualViewport (<= 96px, NEVER forcing 140px overflow)
        const maxHeightPx = Number.parseFloat(menu.style.maxHeight);
        const topPx = Number.parseFloat(menu.style.top);
        expect(maxHeightPx).toBeGreaterThan(0);
        expect(maxHeightPx).toBeLessThanOrEqual(112 - 16);
        expect(maxHeightPx).toBeLessThan(140);
        expect(topPx + maxHeightPx).toBeLessThanOrEqual(112 - 8);

        // Touch pointerEnter MUST NOT change highlighted option; mouse pointerEnter MUST update highlight
        expect(directOptions[0]!.classList.contains('highlighted')).toBe(true);
        expect(directOptions[2]!.classList.contains('highlighted')).toBe(false);

        act(() => {
          dispatchPointerEnter(directOptions[2]!, 'touch');
        });
        expect(directOptions[0]!.classList.contains('highlighted')).toBe(true);
        expect(directOptions[2]!.classList.contains('highlighted')).toBe(false);
        expect(searchInput.getAttribute('aria-activedescendant')).toBe(`${listId}-opt-0`);

        act(() => {
          dispatchPointerEnter(directOptions[2]!, 'mouse');
        });
        expect(directOptions[0]!.classList.contains('highlighted')).toBe(false);
        expect(directOptions[2]!.classList.contains('highlighted')).toBe(true);
        expect(searchInput.getAttribute('aria-activedescendant')).toBe(`${listId}-opt-2`);

        // Close cleanly via Escape (drains mobile Back stack)
        act(() => {
          window.dispatchEvent(new PopStateEvent('popstate'));
        });
        expect(document.body.querySelector('.cc-studio-select-menu')).toBeNull();

        act(() => root.unmount());
      } finally {
        restoreVV();
      }
    });
  });

  describe('6-Theme WCAG AA, WebKit Flex, 320px & Hover/Focus CSS Guards (theme.css)', () => {
    const themeCss = fs
      .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const dharmaCss = fs
      .readFileSync(path.resolve(__dirname, '../../styles/dharma-light.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('guards WebKit flex-collapse with flex: 1 1 auto + min-height: 0 (zero bare flex: 1;) across all 5 scroll bodies', () => {
      const scrollBodySelectors = [
        '.v3-settings-content',
        '.cc-studio-select-list',
        '.v3-shortcuts-body',
        '.v3-confirm-modal-body',
        '.v3-jump-list',
      ];
      for (const sel of scrollBodySelectors) {
        const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g');
        const blocks = Array.from(themeCss.matchAll(re)).map((m) => m[1] ?? '');
        expect(blocks.length, `expected CSS rule for ${sel}`).toBeGreaterThan(0);
        const combined = blocks.join('\n');
        expect(combined, `${sel} must use flex: 1 1 auto`).toMatch(/flex:\s*1\s+1\s+auto\s*;/);
        expect(combined, `${sel} must declare min-height: 0`).toMatch(/min-height:\s*0\s*;/);
        expect(combined, `${sel} must not use bare flex: 1;`).not.toMatch(/flex:\s*1\s*;/);
      }
    });

    it('uses var(--accent) / dark non-monochrome var(--blue) on .v6-theme-active-badge and meets WCAG AA >= 4.5:1 across all 6 themes', () => {
      expect(themeCss).toMatch(/\.v6-theme-active-badge\s*\{[^}]*color:\s*var\(--accent\)\s*;/s);
      expect(themeCss).toMatch(
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.v6-theme-active-badge\s*\{[^}]*color:\s*var\(--blue\)\s*;/s,
      );

      const hexToLuminance = (hex: string): number => {
        const clean = hex.replace('#', '');
        const r = parseInt(clean.slice(0, 2), 16) / 255;
        const g = parseInt(clean.slice(2, 4), 16) / 255;
        const b = parseInt(clean.slice(4, 6), 16) / 255;
        const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
        return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
      };
      const contrast = (fg: string, bg: string): number => {
        const l1 = hexToLuminance(fg);
        const l2 = hexToLuminance(bg);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };

      const extractToken = (css: string, selectorRegex: RegExp, token: string): string => {
        const m = css.match(selectorRegex);
        expect(m, `missing selector block ${selectorRegex}`).toBeTruthy();
        const tm = m![1]!.match(new RegExp(`${token}:\\s*(#[0-9a-fA-F]{6})\\s*;`));
        expect(tm, `missing ${token} in ${selectorRegex}`).toBeTruthy();
        return tm![1]!;
      };

      // Extract real --raised and badge fg tokens (--accent or --blue) directly from theme.css & dharma-light.css
      const darkRootBg = extractToken(themeCss, /:root\s*\{([^}]*)\}/, '--raised');
      const darkRootBlue = extractToken(themeCss, /:root\s*\{([^}]*)\}/, '--blue');

      const classicDarkBg = extractToken(
        themeCss,
        /:root\[data-theme='dark'\]\[data-theme-preset='classic'\]\s*\{([^}]*)\}/,
        '--raised',
      );
      const classicDarkBlue = extractToken(
        themeCss,
        /:root\[data-theme='dark'\]\[data-theme-preset='classic'\]\s*\{([^}]*)\}/,
        '--blue',
      );

      const monoDarkBg = extractToken(themeCss, /\[data-theme-preset='monochrome'\]\s*\{([^}]*)\}/, '--raised');
      const monoDarkAccent = extractToken(themeCss, /\[data-theme-preset='monochrome'\]\s*\{([^}]*)\}/, '--accent');

      const monoLightBg = extractToken(
        themeCss,
        /\[data-theme-preset='monochrome'\]\[data-theme='light'\]\s*\{([^}]*)\}/,
        '--raised',
      );
      const monoLightAccent = extractToken(
        themeCss,
        /\[data-theme-preset='monochrome'\]\[data-theme='light'\]\s*\{([^}]*)\}/,
        '--accent',
      );

      const classicLightBg = extractToken(
        dharmaCss,
        /:root\[data-theme='light'\]:not\(\[data-theme-preset='monochrome'\]\)\s*\{([^}]*)\}/,
        '--raised',
      );
      const classicLightAccent = extractToken(
        dharmaCss,
        /:root\[data-theme='light'\]:not\(\[data-theme-preset='monochrome'\]\)\s*\{([^}]*)\}/,
        '--accent',
      );

      const songZenLightBg = extractToken(
        dharmaCss,
        /:root\[data-theme='light'\]\[data-theme-preset='song_zen'\]\s*\{([^}]*)\}/,
        '--raised',
      );
      const songZenLightAccent = extractToken(
        dharmaCss,
        /:root\[data-theme='light'\]\[data-theme-preset='song_zen'\]\s*\{([^}]*)\}/,
        '--accent',
      );

      const sixThemePairs: Array<[string, string, string]> = [
        ['classic/light', classicLightAccent, classicLightBg],
        ['song_zen/light', songZenLightAccent, songZenLightBg],
        ['monochrome/light', monoLightAccent, monoLightBg],
        ['classic/dark', classicDarkBlue, classicDarkBg],
        ['song_zen/dark', darkRootBlue, darkRootBg],
        ['monochrome/dark', monoDarkAccent, monoDarkBg],
      ];

      for (const [label, fg, bg] of sixThemePairs) {
        const ratio = contrast(fg, bg);
        expect(ratio, `${label} .v6-theme-active-badge (${fg} on ${bg}) = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    });

    it('enforces disabled close-btn pointer-events, @media (hover: hover) gating, inset focus-visible, keyboard JumpPalette compaction, and 320px wrap rules', () => {
      // 1. .v3-modal-close-btn:disabled styled with pointer-events: none
      expect(themeCss).toMatch(/\.v3-modal-close-btn:disabled\s*\{[^}]*pointer-events:\s*none\s*;/s);

      // 2. Base .cc-btn:hover:not(:disabled) and .cc-mini-btn:hover:not(:disabled) gated inside @media (hover: hover)
      expect(themeCss).toMatch(/@media\s*\(hover:\s*hover\)\s*\{\s*\.cc-btn:hover:not\(:disabled\)\s*\{/s);
      expect(themeCss).toMatch(/@media\s*\(hover:\s*hover\)\s*\{\s*\.cc-mini-btn:hover:not\(:disabled\)\s*\{/s);
      // Neither should appear as a top-level unindented unguarded base rule
      expect(themeCss).not.toMatch(/\n\.cc-btn:hover:not\(:disabled\)\s*\{/);
      expect(themeCss).not.toMatch(/\n\.cc-mini-btn:hover:not\(:disabled\)\s*\{/);

      // 3. Inset outline-offset: -2px :focus-visible present for .cc-settings-nav-item, .v3-jump-row, .cc-studio-select-opt
      const insetFocusBlock = themeCss.match(
        /\.cc-settings-nav-item:focus-visible[^{]*\{[^}]*outline-offset:\s*-2px\s*;[^}]*\}/s,
      );
      expect(insetFocusBlock).toBeTruthy();
      expect(insetFocusBlock![0]).toContain('.v3-jump-row:focus-visible');
      expect(insetFocusBlock![0]).toContain('.cc-studio-select-opt:focus-visible');

      // 4. html[data-kb-open='1'] JumpPalette compaction rules
      expect(themeCss).toMatch(/html\[data-kb-open='1'\]\s+\.v3-jump-input-wrap\s*\{[^}]*padding:/s);
      expect(themeCss).toMatch(/html\[data-kb-open='1'\]\s+\.v3-jump-mode-bar\s*\{[^}]*padding:/s);
      expect(themeCss).toMatch(/html\[data-kb-open='1'\]\s+\.v3-jump-list\s*\{[^}]*max-height:\s*max\([^)]*var\(--vvh/s);

      // 5. 320px / narrow viewport wrap rules for .cc-theme-mode-seg, .cc-ws-live-pill, .v3-shortcut-row, .v3-confirm-modal-foot, .cc-banner
      expect(themeCss).toMatch(/\.cc-theme-mode-seg\s*\{[^}]*flex-wrap:\s*wrap\s*;/s);
      expect(themeCss).toMatch(/@media\s*\(max-width:\s*480px\)\s*\{[^}]*\.v3-segmented\.cc-theme-mode-seg\s+button\s*\{[^}]*white-space:\s*normal\s*;/s);
      expect(themeCss).toMatch(/\.cc-ws-live-pill\s*\{[^}]*flex-wrap:\s*wrap\s*;/s);
      expect(themeCss).toMatch(/@media\s*\(max-width:\s*420px\)\s*\{[\s\S]*\.v3-shortcut-row\s*\{[^}]*flex-direction:\s*column\s*;/);
      expect(themeCss).toMatch(/\.v3-confirm-modal-foot\s*\{[^}]*flex-wrap:\s*wrap\s*;/s);
      expect(themeCss).toMatch(/@media\s*\(max-width:\s*420px\)\s*\{[\s\S]*\.v3-confirm-modal-foot\s+\.cc-btn\s*\{[^}]*white-space:\s*normal\s*;/);
      expect(themeCss).toMatch(/\.cc-banner\s*\{[^}]*flex-wrap:\s*wrap\s*;/s);
    });
  });
});
