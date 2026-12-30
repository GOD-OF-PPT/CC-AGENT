// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRegistration } from '@simplewebauthn/browser';
import {
  authApi,
  hostsApi,
  projectsApi,
  type AuditLogItem,
  type AuthUser,
  type CredentialItem,
  type HostItem,
  type PairingCodeResponse,
  type ProjectItem,
  type StoredHarnessCatalogItem,
  type WorktreeConfigInspectionItem,
} from '../../lib/api';
import { acquireModelSheetBodyLock } from '../../lib/mobileTouch';
import { getThemePresetDefinition, type ThemePreset } from '../../lib/theme';
import type { WsPhaseSnapshot } from '../../lib/wsSupervisor';
import { SettingsModal, type SettingsModalTab } from '../modals/SettingsModal';
import { AddToHomeScreenGuide } from '../pwa/AddToHomeScreenGuide';
import {
  PWA_INSTALL_LOADING_DELAY_MS,
  disposePwaInstallPrompt,
  getPwaInstallPromptSnapshot,
  initPwaInstallPrompt,
  resetPwaInstallPromptForTest,
  subscribePwaInstallPrompt,
  triggerPwaInstall,
  type BeforeInstallPromptEvent,
} from '../pwa/installPrompt';
import { SettingsPage } from './SettingsPage';

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createInstallEvent(options?: {
  promptImpl?: () => Promise<void>;
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}) {
  const promptDeferred = createDeferred<void>();
  const choiceDeferred = createDeferred<{ outcome: 'accepted' | 'dismissed' }>();
  const promptSpy = vi.fn(options?.promptImpl ?? (() => promptDeferred.promise));
  const event = new Event('beforeinstallprompt', { cancelable: true }) as BeforeInstallPromptEvent;
  Object.defineProperty(event, 'prompt', { value: promptSpy, configurable: true });
  Object.defineProperty(event, 'userChoice', {
    value: options?.userChoice ?? choiceDeferred.promise,
    configurable: true,
  });
  return { event, promptSpy, promptDeferred, choiceDeferred };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

function setNativeInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: { keyCode?: number; isComposing?: boolean } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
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

const BASE_USER: AuthUser = {
  id: 'u_r15',
  username: 'owner',
  displayName: 'Owner',
  preferences: {
    theme: 'dark',
    themePreset: 'song_zen',
    defaultCloneRootWindows: 'E:/githome',
    defaultCloneRootMac: '~/githome',
    dndEnabled: false,
    dndStart: '23:00',
    dndEnd: '07:00',
  },
  createdAt: '2026-12-20T00:00:00.000Z',
};

const CONNECTED_WS: WsPhaseSnapshot = {
  connected: true,
  phase: 'connected',
  rttMs: 24,
  attempt: 0,
  degraded: false,
};

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'host_online_1',
    name: 'MAC-STUDIO',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.36',
    capabilities: [],
    clis: [],
    cloneRoot: '~/githome',
    online: true,
    lastSeenAt: '2026-12-28T18:00:00.000Z',
    lastAckSeq: 42,
    metrics: { activeSessions: 2 },
    revokedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeProject(id: string, name: string): ProjectItem {
  return {
    id,
    hostId: 'host_online_1',
    name,
    repoPath: `/Users/dev/${name}`,
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-01T00:00:00.000Z',
  };
}

function makeWtInspection(
  overrides: Partial<WorktreeConfigInspectionItem> = {},
): WorktreeConfigInspectionItem {
  return {
    repoPath: '/Users/dev/alpha',
    configSource: 'cc-agent.yaml',
    sharedDirectories: ['node_modules'],
    includePatterns: ['.env.local'],
    setupCommands: ['pnpm install'],
    setupHash: 'aabbccddeeff00112233445566778899',
    setupApproved: false,
    ...overrides,
  };
}

function makeCredential(id: string, label: string, kind: CredentialItem['kind'] = 'passkey'): CredentialItem {
  return {
    id,
    kind,
    label,
    credentialId: kind === 'passkey' ? `cred_${id}` : null,
    transports: kind === 'passkey' ? ['internal'] : [],
    lastUsedAt: null,
    createdAt: '2026-12-20T12:00:00.000Z',
  };
}

function makeAuditLog(index: number, overrides: Partial<AuditLogItem> = {}): AuditLogItem {
  return {
    id: `audit_${index}`,
    actor: 'owner',
    action: `host.action_${index}`,
    targetType: 'host',
    targetId: `host_${index}`,
    detail: { step: index },
    ip: '127.0.0.1',
    userAgent: 'vitest',
    createdAt: new Date(Date.parse('2026-12-28T17:00:00.000Z') - index * 60_000).toISOString(),
    ...overrides,
  };
}

const SAMPLE_CATALOGS: StoredHarnessCatalogItem[] = [
  {
    hostId: 'host_online_1',
    harness: 'claude',
    installed: true,
    source: 'live',
    probedAt: '2026-12-28T18:00:00.000Z',
    updatedAt: '2026-12-28T18:00:00.000Z',
    models: [{ id: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5' }],
  },
];

describe('Round 15 Milestone 5 Finale — SettingsModal, SettingsPage, PWA Install & Scoped CSS Boundaries', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalMatchMedia: typeof window.matchMedia | undefined;
  let originalClipboard: Clipboard | undefined;
  let originalIsSecureContext: PropertyDescriptor | undefined;
  let originalPublicKeyCredential: PropertyDescriptor | undefined;
  let originalExecCommand: typeof document.execCommand | undefined;

  const mount = (node: React.ReactNode) => {
    if (!root) {
      root = createRoot(container);
    }
    act(() => {
      root!.render(node);
    });
  };

  const unmount = () => {
    if (!root) return;
    act(() => {
      root?.unmount();
    });
    root = null;
  };

  beforeEach(() => {
    resetPwaInstallPromptForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    originalMatchMedia = window.matchMedia;
    originalClipboard = navigator.clipboard;
    originalIsSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    originalPublicKeyCredential = Object.getOwnPropertyDescriptor(window, 'PublicKeyCredential');
    originalExecCommand = document.execCommand;

    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('pointer: fine') || query.includes('hover: hover'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    });
  });

  afterEach(() => {
    unmount();
    resetPwaInstallPromptForTest();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalMatchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    }
    if (originalIsSecureContext) {
      Object.defineProperty(window, 'isSecureContext', originalIsSecureContext);
    }
    if (originalClipboard !== undefined) {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: originalClipboard,
      });
    }
    if (originalPublicKeyCredential) {
      Object.defineProperty(window, 'PublicKeyCredential', originalPublicKeyCredential);
    } else {
      Reflect.deleteProperty(window, 'PublicKeyCredential');
    }
    if (originalExecCommand !== undefined) {
      document.execCommand = originalExecCommand;
    } else {
      Reflect.deleteProperty(document, 'execCommand');
    }
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.body.innerHTML = '';
  });

  // =========================================================================
  // 1. WS1 — installPrompt.ts mid-flight canInstall + disposePwaInstallPrompt
  // =========================================================================
  it('1. installPrompt keeps canInstall false while installing even when a second beforeinstallprompt arrives, and disposePwaInstallPrompt resets active install state cleanly', async () => {
    vi.useFakeTimers();

    const dispose1 = initPwaInstallPrompt();
    const dispose2 = initPwaInstallPrompt();
    expect(dispose1).toBe(dispose2);
    expect(dispose1).toBe(disposePwaInstallPrompt);

    const first = createInstallEvent();
    window.dispatchEvent(first.event);
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: true,
      installing: false,
      showInstalling: false,
    });

    const installPromise1 = triggerPwaInstall();
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: true,
      showInstalling: false,
    });

    // A second beforeinstallprompt arrives mid-flight: canInstall MUST remain false while installing === true
    const second = createInstallEvent();
    window.dispatchEvent(second.event);
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: true,
      showInstalling: false,
    });

    // Once first settles, canInstall returns cleanly to true for the buffered second event
    first.promptDeferred.resolve();
    first.choiceDeferred.resolve({ outcome: 'dismissed' });
    await installPromise1;
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: true,
      installing: false,
      showInstalling: false,
    });

    // Start second install, advance past 150ms so showInstalling === true, then dispose mid-flight
    const listener = vi.fn();
    const unsub = subscribePwaInstallPrompt(listener);
    const installPromise2 = triggerPwaInstall();
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: true,
      showInstalling: false,
    });

    vi.advanceTimersByTime(PWA_INSTALL_LOADING_DELAY_MS);
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: true,
      showInstalling: true,
    });

    listener.mockClear();
    disposePwaInstallPrompt();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: false,
      showInstalling: false,
    });

    // Settling the invalidated promise must not mutate snapshot
    second.promptDeferred.resolve();
    second.choiceDeferred.resolve({ outcome: 'accepted' });
    await installPromise2;
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: false,
      showInstalling: false,
      installed: false,
    });

    // Disposing BEFORE the 150ms timer fires also cancels timer so advancing never flips showInstalling
    initPwaInstallPrompt();
    const third = createInstallEvent();
    window.dispatchEvent(third.event);
    const installPromise3 = triggerPwaInstall();
    vi.advanceTimersByTime(PWA_INSTALL_LOADING_DELAY_MS - 10);
    listener.mockClear();
    disposePwaInstallPrompt();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getPwaInstallPromptSnapshot().showInstalling).toBe(false);
    vi.advanceTimersByTime(300);
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      installing: false,
      showInstalling: false,
    });

    third.promptDeferred.reject(new Error('late stale rejection'));
    await installPromise3;
    expect(getPwaInstallPromptSnapshot().error).toBeNull();
    unsub();
  });

  // =========================================================================
  // 2. WS2 — AddToHomeScreenGuide layout invariants, inline-code & copy cues
  // =========================================================================
  it('2. AddToHomeScreenGuide enforces flex-wrap CTA, minmax(0,1fr) list grid with minWidth 0 items, cc-inline-code, and .is-ok/.is-fail copy state cues', async () => {
    vi.useFakeTimers();
    initPwaInstallPrompt();
    const { event } = createInstallEvent();
    window.dispatchEvent(event);

    mount(<AddToHomeScreenGuide />);

    // Native CTA wrapper preserves display: flex + flexWrap: wrap
    const installBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('立即安装应用'),
    ) as HTMLButtonElement;
    expect(installBtn).toBeTruthy();
    const ctaWrap = installBtn.parentElement as HTMLDivElement;
    expect(ctaWrap.style.display).toBe('flex');
    expect(ctaWrap.style.flexWrap).toBe('wrap');

    // <ol> uses gridTemplateColumns: minmax(0, 1fr) and every <li> sets minWidth: 0
    const ol = container.querySelector('ol') as HTMLOListElement;
    expect(ol).toBeTruthy();
    expect(ol.style.gridTemplateColumns).toBe('minmax(0, 1fr)');
    const items = Array.from(ol.querySelectorAll('li'));
    expect(items).toHaveLength(3);
    for (const li of items) {
      expect(li.style.minWidth).toBe('0');
    }

    // Inline code uses .cc-inline-code with CC-AGENT text
    const inlineCode = container.querySelector('code.cc-inline-code');
    expect(inlineCode).toBeTruthy();
    expect(inlineCode?.textContent).toBe('CC-AGENT');

    const findCopyBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) =>
          b.textContent?.includes('复制') ||
          b.textContent?.includes('已复制') ||
          b.textContent?.includes('复制失败'),
      ) as HTMLButtonElement;

    // Copy success -> .is-ok class
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    await act(async () => {
      findCopyBtn().click();
      await Promise.resolve();
    });
    expect(findCopyBtn().classList.contains('is-ok')).toBe(true);
    expect(findCopyBtn().classList.contains('is-fail')).toBe(false);
    expect(findCopyBtn().textContent).toContain('已复制');

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(findCopyBtn().classList.contains('is-ok')).toBe(false);

    // Copy failure -> .is-fail class + error FieldHint
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('Permission denied')) },
    });
    document.execCommand = vi.fn().mockReturnValue(false);
    await act(async () => {
      findCopyBtn().click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findCopyBtn().classList.contains('is-fail')).toBe(true);
    expect(findCopyBtn().classList.contains('is-ok')).toBe(false);
    expect(findCopyBtn().textContent).toContain('复制失败');
    expect(container.textContent).toContain('剪贴板写入被拒绝');
  });

  // =========================================================================
  // 3. WS3 — SettingsModal Worktree wtApprovingProjId keyed lock on switch
  // =========================================================================
  it('3. SettingsModal keyed wtApprovingProjId immediately unlocks Project B when switching StudioSelect mid-flight during Project A approval', async () => {
    const projA = makeProject('proj_a', 'AlphaRepo');
    const projB = makeProject('proj_b', 'BetaRepo');
    const inspectA = createDeferred<WorktreeConfigInspectionItem>();
    const inspectB = createDeferred<WorktreeConfigInspectionItem>();
    const approveA = createDeferred<WorktreeConfigInspectionItem>();

    vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockImplementation((pid) => {
      if (pid === 'proj_a') return inspectA.promise;
      if (pid === 'proj_b') return inspectB.promise;
      return Promise.resolve(makeWtInspection());
    });
    const approveSpy = vi
      .spyOn(projectsApi, 'approveWorktreeSetup')
      .mockImplementation(() => approveA.promise);

    mount(
      <SettingsModal
        open
        tab="hosts"
        onTabChange={vi.fn()}
        onClose={vi.fn()}
        user={BASE_USER}
        hosts={[makeHost()]}
        projects={[projA, projB]}
        modelCatalogs={SAMPLE_CATALOGS}
        modelsRefreshing={false}
        wsSnapshot={CONNECTED_WS}
        theme="dark"
        onProbeWs={vi.fn()}
        onForceReconnectWs={vi.fn()}
        onRefreshHosts={vi.fn(async () => {})}
        onRefreshModels={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );

    inspectA.resolve(
      makeWtInspection({
        repoPath: '/Users/dev/AlphaRepo',
        setupHash: 'hash_alpha_111111111111',
        setupApproved: false,
      }),
    );
    await flushMicrotasks();

    // Auto-opened disclosure shows Project A approval CTA
    const findApproveBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('批准此脚本哈希') || b.textContent?.includes('审批中…'),
      ) as HTMLButtonElement | undefined;

    const btnA = findApproveBtn();
    expect(btnA).toBeTruthy();
    expect(btnA?.disabled).toBe(false);

    // Trigger approval on Project A -> locked while in-flight
    act(() => {
      btnA!.click();
    });
    expect(approveSpy).toHaveBeenCalledWith('proj_a', 'hash_alpha_111111111111');
    expect(findApproveBtn()?.disabled).toBe(true);
    expect(findApproveBtn()?.textContent).toContain('审批中…');

    // Switch StudioSelect to Project B while approveA is STILL pending
    const selectTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="选择要检查配置的项目"]',
    );
    expect(selectTrigger).toBeTruthy();
    act(() => {
      selectTrigger!.click();
    });
    const optionB = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')).find(
      (opt) => opt.textContent?.includes('BetaRepo'),
    );
    expect(optionB).toBeTruthy();
    act(() => {
      optionB!.click();
    });

    inspectB.resolve(
      makeWtInspection({
        repoPath: '/Users/dev/BetaRepo',
        setupHash: 'hash_beta_222222222222',
        setupApproved: false,
      }),
    );
    await flushMicrotasks();

    // Project B's approval button is IMMEDIATELY unlocked (not stuck disabled by Project A!)
    const btnB = findApproveBtn();
    expect(btnB).toBeTruthy();
    expect(btnB?.disabled).toBe(false);
    expect(btnB?.textContent).toContain('批准此脚本哈希');
    expect(container.textContent).toContain('hash_beta_2222');

    // When Project A's stale approval settles late, Project B stays unlocked & uncorrupted
    approveA.resolve(
      makeWtInspection({
        repoPath: '/Users/dev/AlphaRepo',
        setupHash: 'hash_alpha_111111111111',
        setupApproved: true,
      }),
    );
    await flushMicrotasks();

    expect(findApproveBtn()?.disabled).toBe(false);
    expect(container.textContent).toContain('hash_beta_2222');
    expect(container.textContent).toContain('待人工批准');
    expect(container.textContent).not.toContain('已记录该 SHA-256 哈希审批');
  });

  // =========================================================================
  // 4. N3 — SettingsModal approveWorktreeSetup invalidates overlapping inspect
  // =========================================================================
  it('4. SettingsModal N3 wtInspectSeqRef invalidation prevents an overlapping older inspectWorktreeConfig from overwriting an approved Worktree setup', async () => {
    const projA = makeProject('proj_a', 'AlphaRepo');
    const projC = makeProject('proj_c', 'GammaRepo');
    const inspect1 = createDeferred<WorktreeConfigInspectionItem>();
    const inspect2 = createDeferred<WorktreeConfigInspectionItem>();
    const approve1 = createDeferred<WorktreeConfigInspectionItem>();

    let inspectCall = 0;
    vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockImplementation(() => {
      inspectCall += 1;
      return inspectCall === 1 ? inspect1.promise : inspect2.promise;
    });
    vi.spyOn(projectsApi, 'approveWorktreeSetup').mockImplementation(() => approve1.promise);

    const renderWithProjects = (projects: ProjectItem[]) => (
      <SettingsModal
        open
        tab="hosts"
        onTabChange={vi.fn()}
        onClose={vi.fn()}
        user={BASE_USER}
        hosts={[makeHost()]}
        projects={projects}
        modelCatalogs={SAMPLE_CATALOGS}
        modelsRefreshing={false}
        wsSnapshot={CONNECTED_WS}
        theme="dark"
        onProbeWs={vi.fn()}
        onForceReconnectWs={vi.fn()}
        onRefreshHosts={vi.fn(async () => {})}
        onRefreshModels={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );

    mount(renderWithProjects([projA]));
    inspect1.resolve(makeWtInspection({ setupHash: 'hash_n3_1234567890', setupApproved: false }));
    await flushMicrotasks();

    const approveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('批准此脚本哈希'),
    ) as HTMLButtonElement;
    expect(approveBtn).toBeTruthy();

    // Start approval
    act(() => {
      approveBtn.click();
    });

    // While approval is in-flight, projects list updates (changing realProjectIdsKey) -> starts overlapping inspect #2 (wtBusy = true)
    mount(renderWithProjects([projA, projC]));
    expect(inspectCall).toBe(2);
    expect(container.textContent).toContain('正在从宿主机探测 Worktree 配置…');

    // Approval resolves FIRST -> increments wtInspectSeqRef, sets wtBusy(false) & setupApproved: true
    approve1.resolve(makeWtInspection({ setupHash: 'hash_n3_1234567890', setupApproved: true }));
    await flushMicrotasks();

    expect(container.textContent).not.toContain('正在从宿主机探测 Worktree 配置…');
    expect(container.textContent).toContain('已批准');
    expect(container.textContent).toContain('已记录该 SHA-256 哈希审批');

    // Overlapping inspect #2 resolves LATE with stale unapproved snapshot -> MUST be ignored!
    inspect2.resolve(makeWtInspection({ setupHash: 'hash_n3_1234567890', setupApproved: false }));
    await flushMicrotasks();

    expect(container.textContent).toContain('已批准');
    expect(container.textContent).not.toContain('待人工批准');
    expect(container.textContent).not.toContain('正在从宿主机探测 Worktree 配置…');
  });

  // =========================================================================
  // 5. B1 — SettingsModal runRefreshModels refreshModelsSeqRef guard
  // =========================================================================
  it('5. SettingsModal B1 refreshModelsSeqRef prevents stale catalogError leak on close/reopen, prevents Refresh #1 from unlocking Refresh #2, and renders dismissible localized error Banner', async () => {
    const refresh1 = createDeferred<void>();
    const refresh2 = createDeferred<void>();
    const refresh3 = createDeferred<void>();
    let callIdx = 0;
    const onRefreshModels = vi.fn(() => {
      callIdx += 1;
      if (callIdx === 1) return refresh1.promise;
      if (callIdx === 2) return refresh2.promise;
      return refresh3.promise;
    });

    const renderModal = (open: boolean) => (
      <SettingsModal
        open={open}
        tab="models"
        onTabChange={vi.fn()}
        onClose={vi.fn()}
        user={BASE_USER}
        hosts={[makeHost()]}
        modelCatalogs={SAMPLE_CATALOGS}
        modelsRefreshing={false}
        wsSnapshot={CONNECTED_WS}
        theme="dark"
        onProbeWs={vi.fn()}
        onForceReconnectWs={vi.fn()}
        onRefreshHosts={vi.fn(async () => {})}
        onRefreshModels={onRefreshModels}
        onUserUpdated={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );

    const openCatalogsSubtab = () => {
      const tabBtn = container.querySelector<HTMLButtonElement>('#cc-models-tab-catalogs');
      expect(tabBtn).toBeTruthy();
      act(() => {
        tabBtn!.click();
      });
    };

    const findRefreshAllBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('刷新全部主机模型') || b.textContent?.includes('刷新中…'),
      ) as HTMLButtonElement | undefined;

    // Part A: Close modal while Refresh #1 is in-flight, then #1 rejects -> reopen must have zero stale error
    mount(renderModal(true));
    openCatalogsSubtab();
    act(() => {
      findRefreshAllBtn()!.click();
    });
    expect(onRefreshModels).toHaveBeenCalledTimes(1);

    mount(renderModal(false));
    refresh1.reject(new Error('Failed to fetch'));
    await flushMicrotasks();

    mount(renderModal(true));
    openCatalogsSubtab();
    expect(container.querySelector('.cc-banner-error')).toBeNull();
    expect(findRefreshAllBtn()?.disabled).toBe(false);

    // Part B: Start Refresh #2, close -> reopen -> start Refresh #3; settling #2 first must NOT unlock or clobber #3
    act(() => {
      findRefreshAllBtn()!.click();
    });
    expect(onRefreshModels).toHaveBeenCalledTimes(2);

    mount(renderModal(false));
    mount(renderModal(true));
    openCatalogsSubtab();
    act(() => {
      findRefreshAllBtn()!.click();
    });
    expect(onRefreshModels).toHaveBeenCalledTimes(3);
    expect(findRefreshAllBtn()?.disabled).toBe(true);
    expect(findRefreshAllBtn()?.textContent).toContain('刷新中…');

    // Refresh #2 rejects BEFORE Refresh #3 settles -> #3 stays locked and no error from #2 leaks
    refresh2.reject(new Error('Failed to fetch'));
    await flushMicrotasks();
    expect(findRefreshAllBtn()?.disabled).toBe(true);
    expect(findRefreshAllBtn()?.textContent).toContain('刷新中…');
    expect(container.querySelector('.cc-banner-error')).toBeNull();

    // Refresh #3 rejects -> unlocks button and shows localized dismissible <Banner tone="error" role="alert">
    refresh3.reject(new Error('NetworkError when attempting to fetch resource'));
    await flushMicrotasks();
    expect(findRefreshAllBtn()?.disabled).toBe(false);
    const errBanner = container.querySelector<HTMLElement>('.cc-banner-error');
    expect(errBanner).toBeTruthy();
    expect(errBanner?.getAttribute('role')).toBe('alert');
    expect(errBanner?.textContent).toContain('网络连接异常，请检查网络后重试');
    expect(errBanner?.textContent).not.toContain('NetworkError');

    const closeBtn = errBanner?.querySelector<HTMLButtonElement>('.cc-banner-close');
    expect(closeBtn).toBeTruthy();
    act(() => {
      closeBtn!.click();
    });
    expect(container.querySelector('.cc-banner-error')).toBeNull();
  });

  // =========================================================================
  // 6. WS3 — SettingsModal body scroll lock, backdrop classes & aria-controls
  // =========================================================================
  it('6. SettingsModal acquires/releases body.v3-model-sheet-open via ref-counted lock, renders backdrop classes, and wires Worktree & PWA disclosure aria-controls', async () => {
    vi.spyOn(projectsApi, 'inspectWorktreeConfig').mockResolvedValue(
      makeWtInspection({ setupCommands: [], setupApproved: true }),
    );

    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

    const renderModal = (open: boolean, tab: SettingsModalTab = 'hosts') => (
      <SettingsModal
        open={open}
        tab={tab}
        onTabChange={vi.fn()}
        onClose={vi.fn()}
        user={BASE_USER}
        hosts={[makeHost()]}
        projects={[makeProject('proj_1', 'RepoOne')]}
        modelCatalogs={SAMPLE_CATALOGS}
        modelsRefreshing={false}
        wsSnapshot={CONNECTED_WS}
        theme="dark"
        onProbeWs={vi.fn()}
        onForceReconnectWs={vi.fn()}
        onRefreshHosts={vi.fn(async () => {})}
        onRefreshModels={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
        onToggleTheme={vi.fn()}
      />
    );

    mount(renderModal(true, 'hosts'));
    await flushMicrotasks();

    // Body lock acquired & backdrop classes present
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
    const backdrop = container.querySelector('.v3-modal-backdrop.v3-settings-backdrop');
    expect(backdrop).toBeTruthy();

    // Worktree disclosure aria-controls matches panel ID
    const wtDisclosure = container.querySelector<HTMLButtonElement>(
      'button.cc-settings-disclosure-head[aria-controls="cc-settings-worktree-panel"]',
    );
    expect(wtDisclosure).toBeTruthy();
    expect(wtDisclosure?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('#cc-settings-worktree-panel')).toBeNull();
    act(() => {
      wtDisclosure!.click();
    });
    expect(wtDisclosure?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('#cc-settings-worktree-panel')).toBeTruthy();

    // Appearance tab PWA disclosure aria-controls matches panel ID
    mount(renderModal(true, 'appearance'));
    const pwaDisclosure = container.querySelector<HTMLButtonElement>(
      'button.cc-settings-disclosure-head[aria-controls="cc-settings-pwa-panel"]',
    );
    expect(pwaDisclosure).toBeTruthy();
    expect(pwaDisclosure?.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('#cc-settings-pwa-panel')).toBeNull();
    act(() => {
      pwaDisclosure!.click();
    });
    expect(pwaDisclosure?.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('#cc-settings-pwa-panel')).toBeTruthy();

    // Ref-counting: an external body lock survives SettingsModal close until released
    const releaseExternal = acquireModelSheetBodyLock();
    mount(renderModal(false, 'appearance'));
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
    releaseExternal();
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

    // Reopening then unmounting directly releases body lock
    mount(renderModal(true, 'appearance'));
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
    unmount();
    expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
  });

  // =========================================================================
  // 7. WS3 — SettingsModal 2D nav keyboard (Arrow/Home/End + IME 229) & theme radio fallback
  // =========================================================================
  it('7. SettingsModal .v3-settings-nav supports 2D Arrow/Home/End navigation with IME 229 guard and v6-theme-grid guarantees one tabIndex=0 radio on unknown preset fallback', async () => {
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });

    function ControlledModal({ preset }: { preset: ThemePreset }) {
      const [tab, setTab] = useState<SettingsModalTab>('models');
      return (
        <SettingsModal
          open
          tab={tab}
          onTabChange={setTab}
          onClose={vi.fn()}
          user={BASE_USER}
          hosts={[makeHost()]}
          modelCatalogs={SAMPLE_CATALOGS}
          modelsRefreshing={false}
          wsSnapshot={CONNECTED_WS}
          theme="dark"
          themePreset={preset}
          onProbeWs={vi.fn()}
          onForceReconnectWs={vi.fn()}
          onRefreshHosts={vi.fn(async () => {})}
          onRefreshModels={vi.fn(async () => {})}
          onUserUpdated={vi.fn()}
          onToggleTheme={vi.fn()}
        />
      );
    }

    mount(<ControlledModal preset={'unknown_legacy_preset' as ThemePreset} />);
    await flushMicrotasks();

    const getNavItems = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-settings-nav .cc-settings-nav-item'));
    const navItems = getNavItems();
    expect(navItems).toHaveLength(4);

    act(() => {
      navItems[0]!.focus();
    });
    expect(navItems[0]!.getAttribute('aria-current')).toBe('page');

    // IME keyCode 229 & isComposing MUST be ignored
    act(() => {
      dispatchKeyDown(navItems[0]!, 'ArrowDown', { keyCode: 229 });
      dispatchKeyDown(navItems[0]!, 'ArrowRight', { isComposing: true });
    });
    expect(document.activeElement).toBe(navItems[0]);
    expect(getNavItems()[0]!.getAttribute('aria-current')).toBe('page');

    // ArrowDown -> index 1 (hosts)
    act(() => {
      dispatchKeyDown(getNavItems()[0]!, 'ArrowDown');
    });
    expect(document.activeElement).toBe(getNavItems()[1]);
    expect(getNavItems()[1]!.getAttribute('aria-current')).toBe('page');

    // ArrowRight -> index 2 (appearance)
    act(() => {
      dispatchKeyDown(getNavItems()[1]!, 'ArrowRight');
    });
    expect(document.activeElement).toBe(getNavItems()[2]);
    expect(getNavItems()[2]!.getAttribute('aria-current')).toBe('page');

    // End -> index 3 (security)
    act(() => {
      dispatchKeyDown(getNavItems()[2]!, 'End');
    });
    await flushMicrotasks();
    expect(document.activeElement).toBe(getNavItems()[3]);
    expect(getNavItems()[3]!.getAttribute('aria-current')).toBe('page');

    // ArrowLeft -> index 2 (appearance)
    act(() => {
      dispatchKeyDown(getNavItems()[3]!, 'ArrowLeft');
    });
    expect(document.activeElement).toBe(getNavItems()[2]);
    expect(getNavItems()[2]!.getAttribute('aria-current')).toBe('page');

    // Verify v6-theme-grid guarantees exactly one focusable tabIndex=0 radio via activePresetDef.id fallback
    const radios = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v6-theme-grid [role="radio"]'),
    );
    expect(radios.length).toBeGreaterThanOrEqual(3);
    const focusableRadios = radios.filter((r) => r.tabIndex === 0);
    const checkedRadios = radios.filter((r) => r.getAttribute('aria-checked') === 'true');
    expect(focusableRadios).toHaveLength(1);
    expect(checkedRadios).toHaveLength(1);
    expect(focusableRadios[0]).toBe(checkedRadios[0]);
    const expectedDef = getThemePresetDefinition('unknown_legacy_preset' as ThemePreset);
    expect(focusableRadios[0]!.textContent).toContain(expectedDef.name);

    // ArrowUp -> index 1, Home -> index 0
    act(() => {
      dispatchKeyDown(getNavItems()[2]!, 'ArrowUp');
    });
    expect(document.activeElement).toBe(getNavItems()[1]);
    act(() => {
      dispatchKeyDown(getNavItems()[1]!, 'Home');
    });
    expect(document.activeElement).toBe(getNavItems()[0]);
    expect(getNavItems()[0]!.getAttribute('aria-current')).toBe('page');
  });

  // =========================================================================
  // 8. WS4 — SettingsPage action-scoped busy states, inFlightRef & standalone refresh
  // =========================================================================
  it('8. SettingsPage isolates action-scoped busy states + inFlightRef guards so refresh/pairing never unlocks an in-flight host stop ConfirmModal, and standalone refresh catches rejections cleanly', async () => {
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });

    const stopDeferred = createDeferred<{ ok: boolean; rpcAcked: boolean }>();
    const refreshDeferred = createDeferred<void>();
    const pairingDeferred = createDeferred<PairingCodeResponse>();

    vi.spyOn(hostsApi, 'stop').mockImplementation(() => stopDeferred.promise as never);
    const createPairingSpy = vi
      .spyOn(hostsApi, 'createPairingCode')
      .mockImplementation(() => pairingDeferred.promise);

    let refreshCall = 0;
    const onRefreshHosts = vi.fn(() => {
      refreshCall += 1;
      if (refreshCall === 1) return refreshDeferred.promise;
      if (refreshCall === 2) return Promise.resolve();
      return Promise.reject(new Error('Failed to fetch'));
    });

    mount(
      <SettingsPage
        user={BASE_USER}
        hosts={[makeHost()]}
        section="all"
        embedded={false}
        onRefreshHosts={onRefreshHosts}
        onUserUpdated={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // Open stop ConfirmModal and trigger stop host
    const stopBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('停止连接'),
    ) as HTMLButtonElement;
    expect(stopBtn).toBeTruthy();
    act(() => {
      stopBtn.click();
    });

    const confirmStopBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认停止连接'),
    ) as HTMLButtonElement;
    expect(confirmStopBtn).toBeTruthy();
    act(() => {
      confirmStopBtn.click();
    });
    expect(confirmStopBtn.disabled).toBe(true);

    // While host stop is in-flight, run card Refresh AND Pairing generation and settle both FIRST
    const hostCardHeader = container.querySelector('.cc-card-header')!;
    const cardRefreshBtn = Array.from(hostCardHeader.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('刷新'),
    ) as HTMLButtonElement;
    const togglePairBtn = Array.from(hostCardHeader.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('配对新主机'),
    ) as HTMLButtonElement;

    act(() => {
      cardRefreshBtn.click();
      // Synchronous second click must be ignored by refreshingHostsRef guard
      cardRefreshBtn.click();
    });
    expect(onRefreshHosts).toHaveBeenCalledTimes(1);

    act(() => {
      togglePairBtn.click();
    });
    const genPairBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('生成配对码'),
    ) as HTMLButtonElement;
    act(() => {
      genPairBtn.click();
      genPairBtn.click();
    });
    expect(createPairingSpy).toHaveBeenCalledTimes(1);

    // Resolve both refresh & pairing BEFORE host stop settles
    refreshDeferred.resolve();
    pairingDeferred.resolve({
      id: 'pair_1',
      code: 'ABCD-1234',
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      cliCommand: 'cc-host pair ABCD-1234',
    });
    await flushMicrotasks();

    // Host stop ConfirmModal MUST STILL be open and locked (busy === true -> "处理中…", Cancel disabled)
    const confirmModalEl = document.body.querySelector<HTMLElement>('.v3-confirm-modal-backdrop');
    expect(confirmModalEl).toBeTruthy();
    const footBtns = Array.from(confirmModalEl!.querySelectorAll<HTMLButtonElement>('.v3-confirm-modal-foot button'));
    expect(footBtns).toHaveLength(2);
    expect(footBtns[0]!.disabled).toBe(true); // Cancel locked
    expect(footBtns[1]!.disabled).toBe(true); // Confirm locked
    expect(footBtns[1]!.textContent).toContain('处理中…');
    expect(footBtns[1]!.getAttribute('aria-busy')).toBe('true');
    // Host card's own 停止连接 & 吊销令牌 buttons also stay disabled while stop is in-flight
    expect(stopBtn.disabled).toBe(true);
    // Pressing Escape must NOT dismiss busy ConfirmModal
    act(() => {
      dispatchKeyDown(window, 'Escape');
    });
    expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeTruthy();

    // Now settle host stop -> modal closes cleanly
    stopDeferred.resolve({ ok: true, rpcAcked: true });
    await flushMicrotasks();
    expect(document.body.querySelector('.v3-confirm-modal-backdrop')).toBeNull();

    // Standalone header 刷新 handles onRefreshHosts rejection without unhandled promise rejection
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    try {
      const headerRefreshBtn = container.querySelector<HTMLButtonElement>('div > div > button');
      expect(headerRefreshBtn?.textContent).toContain('刷新');
      act(() => {
        headerRefreshBtn!.click();
      });
      await flushMicrotasks();
      expect(unhandled).not.toHaveBeenCalled();
      expect(container.querySelector('.cc-banner-error')?.textContent).toContain(
        '网络连接异常，请检查网络后重试',
      );
    } finally {
      window.removeEventListener('unhandledrejection', unhandled);
    }
  });

  // =========================================================================
  // 9. WS4 — SettingsPage pairing code 1s setInterval stops on expiry & restarts
  // =========================================================================
  it('9. SettingsPage stops the 1s pairing countdown setInterval immediately on expiry and restarts cleanly when regenerating a fresh pairing code', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T18:00:00.000Z'));

    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });

    let pairingSeq = 0;
    vi.spyOn(hostsApi, 'createPairingCode').mockImplementation(async () => {
      pairingSeq += 1;
      const ttlMs = pairingSeq === 1 ? 3_000 : 600_000;
      return {
        id: `pair_${pairingSeq}`,
        code: pairingSeq === 1 ? 'CODE-EXP1' : 'CODE-NEW2',
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
        cliCommand: `cc-host pair CODE-${pairingSeq}`,
      };
    });

    let oneSecTicks = 0;
    const origSetInterval = window.setInterval.bind(window);
    const origClearInterval = window.clearInterval.bind(window);
    const active1sIds = new Set<unknown>();

    vi.spyOn(window, 'setInterval').mockImplementation(((cb: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 1000 && typeof cb === 'function') {
        const id = origSetInterval(() => {
          oneSecTicks += 1;
          cb(...args);
        }, ms);
        active1sIds.add(id);
        return id;
      }
      return origSetInterval(cb, ms, ...args);
    }) as typeof window.setInterval);

    vi.spyOn(window, 'clearInterval').mockImplementation(((id?: unknown) => {
      if (id !== undefined) active1sIds.delete(id);
      return origClearInterval(id as number);
    }) as typeof window.clearInterval);

    mount(
      <SettingsPage
        user={BASE_USER}
        hosts={[]}
        section="hosts"
        onRefreshHosts={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const genBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('生成配对码'),
    ) as HTMLButtonElement;
    act(() => {
      genBtn.click();
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('CODE-EXP1');
    expect(container.textContent).toContain('00:03');
    expect(active1sIds.size).toBe(1);

    // Tick 1s -> 00:02, 2s -> 00:01, 3s -> expired
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(container.textContent).toContain('00:02');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(container.textContent).toContain('配对码已过期');
    expect(active1sIds.size).toBe(0);

    // Zero additional ticks after expiry
    const ticksAtExpiry = oneSecTicks;
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(oneSecTicks).toBe(ticksAtExpiry);

    // Regenerate fresh pairing code -> restarts 1s countdown cleanly
    const regenBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('重新生成'),
    ) as HTMLButtonElement;
    expect(regenBtn).toBeTruthy();
    act(() => {
      regenBtn.click();
    });
    await flushMicrotasks();

    expect(container.textContent).toContain('CODE-NEW2');
    expect(container.textContent).toContain('10:00');
    expect(active1sIds.size).toBe(1);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(oneSecTicks).toBe(ticksAtExpiry + 1);
    expect(container.textContent).toContain('09:59');
  });

  // =========================================================================
  // 10. WS4 — SettingsPage loadSecurityData & loadMoreAuditLogs monotonic sequencing
  // =========================================================================
  it('10. SettingsPage enforces monotonic securityReqSeqRef sequencing across loadSecurityData and loadMoreAuditLogs so stale responses never overwrite newer data', async () => {
    const creds1 = createDeferred<{ items: CredentialItem[] }>();
    const logs1 = createDeferred<{ items: AuditLogItem[] }>();
    const creds2 = createDeferred<{ items: CredentialItem[] }>();
    const logs2 = createDeferred<{ items: AuditLogItem[] }>();
    const morePage2 = createDeferred<{ items: AuditLogItem[] }>();
    const creds3 = createDeferred<{ items: CredentialItem[] }>();
    const logs3 = createDeferred<{ items: AuditLogItem[] }>();

    let credsCall = 0;
    let logsCall = 0;
    vi.spyOn(authApi, 'listCredentials').mockImplementation(() => {
      credsCall += 1;
      if (credsCall === 1) return creds1.promise;
      if (credsCall === 2) return creds2.promise;
      return creds3.promise;
    });
    vi.spyOn(authApi, 'listAuditLogs').mockImplementation((_limit, offset = 0) => {
      if (offset > 0) return morePage2.promise;
      logsCall += 1;
      if (logsCall === 1) return logs1.promise;
      if (logsCall === 2) return logs2.promise;
      return logs3.promise;
    });

    const renderPage = (section: 'all' | 'security') => (
      <SettingsPage
        user={BASE_USER}
        hosts={[makeHost()]}
        section={section}
        onRefreshHosts={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
      />
    );

    // Start load #1 (section='all'), then switch to section='security' to start newer load #2
    mount(renderPage('all'));
    mount(renderPage('security'));
    expect(credsCall).toBe(2);
    expect(logsCall).toBe(2);

    // Resolve newer load #2 FIRST with 40 items (so auditHasMore = true)
    const fortyLogs = Array.from({ length: 40 }, (_, i) =>
      makeAuditLog(i + 1, { action: `fresh.event_${i + 1}` }),
    );
    creds2.resolve({ items: [makeCredential('pk_new', 'NewerMacBook')] });
    logs2.resolve({ items: fortyLogs });
    await flushMicrotasks();

    expect(container.textContent).toContain('NewerMacBook');
    expect(container.textContent).toContain('fresh.event_1');

    // Older load #1 resolves LATE -> must NOT overwrite newer credentials or logs!
    creds1.resolve({ items: [makeCredential('pk_stale', 'StaleOldDevice')] });
    logs1.resolve({ items: [makeAuditLog(999, { action: 'stale.out_of_order_event' })] });
    await flushMicrotasks();

    expect(container.textContent).toContain('NewerMacBook');
    expect(container.textContent).not.toContain('StaleOldDevice');
    expect(container.textContent).not.toContain('stale.out_of_order_event');

    // Expand visible audit count until "加载更早记录" is revealed
    for (let i = 0; i < 4; i += 1) {
      const showMoreBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('显示更多'),
      ) as HTMLButtonElement | undefined;
      if (!showMoreBtn) break;
      act(() => {
        showMoreBtn.click();
      });
    }
    const loadOlderBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('加载更早记录'),
    ) as HTMLButtonElement;
    expect(loadOlderBtn).toBeTruthy();

    // Start loadMoreAuditLogs (captures baseSeq), then click Audit card 刷新 to trigger load #3
    act(() => {
      loadOlderBtn.click();
    });
    const auditRefreshBtn = Array.from(container.querySelectorAll('.cc-card-header button')).find((b) =>
      b.textContent?.includes('刷新'),
    ) as HTMLButtonElement;
    expect(auditRefreshBtn).toBeTruthy();
    act(() => {
      auditRefreshBtn.click();
    });

    creds3.resolve({ items: [makeCredential('pk_latest', 'LatestKey')] });
    logs3.resolve({ items: [makeAuditLog(500, { action: 'latest.only_event' })] });
    await flushMicrotasks();
    expect(container.textContent).toContain('latest.only_event');

    // Older loadMoreAuditLogs resolves LATE -> must NOT append stale page 2 logs
    morePage2.resolve({ items: [makeAuditLog(777, { action: 'stale.page2_log' })] });
    await flushMicrotasks();

    expect(container.textContent).toContain('latest.only_event');
    expect(container.textContent).not.toContain('stale.page2_log');
  });

  // =========================================================================
  // 11. WS4 — SettingsPage initial security load failure shows StatePanel error + retry
  // =========================================================================
  it('11. SettingsPage renders honest StatePanel variant="error" with 重试加载 on initial security load failure instead of false empty copy, and recovers cleanly on retry', async () => {
    const listCredsSpy = vi
      .spyOn(authApi, 'listCredentials')
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ items: [makeCredential('pk_recovered', 'RecoveredFaceID')] });
    const listLogsSpy = vi
      .spyOn(authApi, 'listAuditLogs')
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockResolvedValueOnce({ items: [makeAuditLog(1, { action: 'auth.login_ok' })] });

    mount(
      <SettingsPage
        user={BASE_USER}
        hosts={[]}
        section="security"
        embedded
        onRefreshHosts={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // Both Passkey & Audit cards render honest error StatePanel (never false "暂无..." empty text!)
    const errorPanels = Array.from(container.querySelectorAll<HTMLElement>('.cc-state-panel.is-error'));
    expect(errorPanels).toHaveLength(2);
    expect(errorPanels[0]!.getAttribute('role')).toBe('alert');
    expect(errorPanels[1]!.getAttribute('role')).toBe('alert');
    expect(container.textContent).toContain('加载认证凭证失败');
    expect(container.textContent).toContain('加载审计日志失败');
    expect(container.textContent).not.toContain('暂无已绑定的认证凭证。');
    expect(container.textContent).not.toContain('暂无审计记录。');

    const retryBtn = errorPanels[0]!.querySelector<HTMLButtonElement>('button');
    expect(retryBtn?.textContent).toContain('重试加载');

    act(() => {
      retryBtn!.click();
    });
    await flushMicrotasks();

    expect(listCredsSpy).toHaveBeenCalledTimes(2);
    expect(listLogsSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelectorAll('.cc-state-panel.is-error')).toHaveLength(0);
    expect(container.querySelector('.cc-banner-error')).toBeNull();
    expect(container.textContent).toContain('RecoveredFaceID');
    expect(container.textContent).toContain('auth.login_ok');
  });

  // =========================================================================
  // 12. WS4 — SettingsPage all 3 <form noValidate> IME Enter guards
  // =========================================================================
  it('12. SettingsPage marks all 3 forms noValidate and guards IME isComposing / keyCode 229 on Enter so CJK composition never prematurely submits or triggers WebAuthn startRegistration()', async () => {
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });
    const createPairSpy = vi.spyOn(hostsApi, 'createPairingCode').mockResolvedValue({
      id: 'p1',
      code: '1234',
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      cliCommand: 'cc-host pair 1234',
    });
    const updatePrefsSpy = vi.spyOn(authApi, 'updatePreferences').mockResolvedValue({
      preferences: BASE_USER.preferences,
    });
    const addPasskeyOptsSpy = vi.spyOn(authApi, 'addPasskeyOptions').mockResolvedValue({
      challengeId: 'ch_1',
      options: {},
    });
    vi.mocked(startRegistration).mockClear();
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function MockPublicKeyCredential() {},
    });

    mount(
      <SettingsPage
        user={BASE_USER}
        hosts={[]}
        section="all"
        onRefreshHosts={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
      />,
    );
    await flushMicrotasks();

    // All 3 forms MUST carry noValidate
    const forms = Array.from(container.querySelectorAll<HTMLFormElement>('form'));
    expect(forms).toHaveLength(3);
    for (const form of forms) {
      expect(form.noValidate).toBe(true);
    }

    const pairInput = container.querySelector<HTMLInputElement>('input[aria-label="主机别名"]')!;
    const passkeyInput = container.querySelector<HTMLInputElement>('input[aria-label="新设备名称"]')!;
    const winCloneInput = Array.from(container.querySelectorAll<HTMLInputElement>('input.cc-input.mono'))[0]!;
    expect(pairInput).toBeTruthy();
    expect(passkeyInput).toBeTruthy();
    expect(winCloneInput).toBeTruthy();

    // Make preferences form dirty so submit would fire if unguarded
    act(() => {
      setNativeInputValue(winCloneInput, 'D:/repos');
    });

    for (const input of [pairInput, winCloneInput, passkeyInput]) {
      let evComposing!: KeyboardEvent;
      let ev229!: KeyboardEvent;
      let evNormal!: KeyboardEvent;
      act(() => {
        evComposing = dispatchKeyDown(input, 'Enter', { isComposing: true });
        ev229 = dispatchKeyDown(input, 'Enter', { keyCode: 229 });
        evNormal = dispatchKeyDown(input, 'Enter', { keyCode: 13, isComposing: false });
      });
      expect(evComposing.defaultPrevented).toBe(true);
      expect(ev229.defaultPrevented).toBe(true);
      expect(evNormal.defaultPrevented).toBe(false);
    }

    expect(createPairSpy).not.toHaveBeenCalled();
    expect(updatePrefsSpy).not.toHaveBeenCalled();
    expect(addPasskeyOptsSpy).not.toHaveBeenCalled();
    expect(startRegistration).not.toHaveBeenCalled();
  });

  // =========================================================================
  // 13. WS4 — Audit search focus-gated data-escape-trap, Escape isolation & focus restore
  // =========================================================================
  it('13. SettingsPage audit search gates data-escape-trap strictly on focus+non-empty, isolates IME-guarded Escape from parent SettingsModal, and restores focus on clear button & filtered-empty CTA', async () => {
    vi.spyOn(authApi, 'listCredentials').mockResolvedValue({ items: [] });
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({
      items: [
        makeAuditLog(1, { action: 'host.pair_succeeded', targetId: 'host_alpha' }),
        makeAuditLog(2, { action: 'auth.passkey_added', targetId: 'pk_1' }),
      ],
    });
    const onClose = vi.fn();

    mount(
      <SettingsModal
        open
        tab="security"
        onTabChange={vi.fn()}
        onClose={onClose}
        user={BASE_USER}
        hosts={[makeHost()]}
        modelCatalogs={SAMPLE_CATALOGS}
        modelsRefreshing={false}
        wsSnapshot={CONNECTED_WS}
        theme="dark"
        onProbeWs={vi.fn()}
        onForceReconnectWs={vi.fn()}
        onRefreshHosts={vi.fn(async () => {})}
        onRefreshModels={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
        onToggleTheme={vi.fn()}
      />,
    );
    await flushMicrotasks();

    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="筛选审计日志"]')!;
    expect(searchInput).toBeTruthy();

    // Unfocused & empty -> no data-escape-trap
    expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

    // Focused & empty -> STILL no data-escape-trap
    act(() => {
      searchInput.focus();
    });
    expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

    // Focused & non-empty -> data-escape-trap === 'true'
    act(() => {
      setNativeInputValue(searchInput, 'nomatch_xyz');
    });
    expect(searchInput.getAttribute('data-escape-trap')).toBe('true');

    // Blurred while non-empty -> data-escape-trap returns to null
    act(() => {
      searchInput.blur();
    });
    expect(searchInput.getAttribute('data-escape-trap')).toBeNull();

    // Refocus -> data-escape-trap === 'true'; IME Escape (229) is ignored; normal Escape clears query WITHOUT closing SettingsModal
    act(() => {
      searchInput.focus();
    });
    expect(searchInput.getAttribute('data-escape-trap')).toBe('true');

    act(() => {
      dispatchKeyDown(searchInput, 'Escape', { keyCode: 229 });
    });
    expect(searchInput.value).toBe('nomatch_xyz');
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      dispatchKeyDown(searchInput, 'Escape');
    });
    expect(searchInput.value).toBe('');
    expect(searchInput.getAttribute('data-escape-trap')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Filtered-empty StatePanel "清空筛选" clears query & restores focus to auditSearchInputRef
    act(() => {
      setNativeInputValue(searchInput, 'definitely_missing_token');
    });
    const emptyPanel = container.querySelector<HTMLElement>('.cc-state-panel.is-filtered-empty');
    expect(emptyPanel).toBeTruthy();
    const resetFilterBtn = emptyPanel!.querySelector<HTMLButtonElement>('button')!;
    expect(resetFilterBtn.textContent).toContain('清空筛选');
    act(() => {
      resetFilterBtn.focus();
      resetFilterBtn.click();
    });
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);

    // Clear button (.cc-audit-clear-btn) clears query & restores focus to auditSearchInputRef
    act(() => {
      setNativeInputValue(searchInput, 'host.pair');
    });
    const clearBtn = container.querySelector<HTMLButtonElement>('.cc-audit-clear-btn')!;
    expect(clearBtn).toBeTruthy();
    act(() => {
      clearBtn.focus();
      clearBtn.click();
    });
    expect(searchInput.value).toBe('');
    expect(document.activeElement).toBe(searchInput);
  });

  // =========================================================================
  // 14. WS4 + N2 — passkeyDeleteConfirm auto-disarm, passkeyBusy disable, DisabledHint XOR title, logout error & LATEST_HOST_VERSION
  // =========================================================================
  it('14. SettingsPage auto-disarms passkeyDeleteConfirm across all 5 triggers, disables Passkey delete while passkeyBusy (N2), enforces DisabledHint data-tip XOR title, localizes logout errors, and keeps LATEST_HOST_VERSION synced', async () => {
    Object.defineProperty(window, 'PublicKeyCredential', {
      configurable: true,
      value: function MockPublicKeyCredential() {},
    });

    const pk1 = makeCredential('pk_1', 'MacBook Touch ID');
    const pk2 = makeCredential('pk_2', 'iPhone Face ID');
    const pk3 = makeCredential('pk_3', 'YubiKey USB');
    let currentCreds: CredentialItem[] = [pk1, pk2, pk3];

    vi.spyOn(authApi, 'listCredentials').mockImplementation(async () => ({ items: currentCreds }));
    vi.spyOn(authApi, 'listAuditLogs').mockResolvedValue({ items: [] });

    const addOptsDeferred = createDeferred<{ challengeId: string; options: Record<string, unknown> }>();
    vi.spyOn(authApi, 'addPasskeyOptions').mockImplementation(() => addOptsDeferred.promise);

    const deletePk1Deferred = createDeferred<{ ok: boolean }>();
    vi.spyOn(authApi, 'deletePasskey').mockImplementation(() => deletePk1Deferred.promise as never);

    const onLogout = vi.fn().mockRejectedValue(new Error('Failed to fetch'));

    const renderPage = (section: 'security' | 'hosts' = 'security') => (
      <SettingsPage
        user={BASE_USER}
        hosts={[]}
        section={section}
        embedded
        onRefreshHosts={vi.fn(async () => {})}
        onUserUpdated={vi.fn()}
        onLogout={onLogout}
      />
    );

    const getDeleteBtns = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) =>
          b.textContent?.trim() === '移除' ||
          b.textContent?.trim() === '确认移除？' ||
          b.textContent?.trim() === '移除中…',
      );

    mount(renderPage('security'));
    await flushMicrotasks();

    // Multiple login factors -> no DisabledHint wrapper; delete buttons have title and no data-tip
    expect(container.querySelector('.cc-disabled-hint-wrap')).toBeNull();
    expect(getDeleteBtns()).toHaveLength(3);
    expect(getDeleteBtns()[0]!.getAttribute('title')).toBe('移除此设备 Passkey');
    expect(getDeleteBtns()[0]!.getAttribute('data-tip')).toBeNull();

    // Trigger 1: section change disarms armed passkey
    act(() => {
      getDeleteBtns()[0]!.click();
    });
    expect(getDeleteBtns()[0]!.textContent).toBe('确认移除？');
    mount(renderPage('hosts'));
    mount(renderPage('security'));
    await flushMicrotasks();
    expect(getDeleteBtns()[0]!.textContent).toBe('移除');

    // Trigger 2 + N2: passkeyBusy auto-disarms AND disables all Passkey delete buttons
    act(() => {
      getDeleteBtns()[0]!.click();
    });
    expect(getDeleteBtns()[0]!.textContent).toBe('确认移除？');
    const addPasskeyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('添加 Passkey'),
    ) as HTMLButtonElement;
    act(() => {
      addPasskeyBtn.click();
    });
    for (const delBtn of getDeleteBtns()) {
      expect(delBtn.disabled).toBe(true);
      expect(delBtn.textContent).toBe('移除');
    }

    // Settle passkeyBusy (reject cleanly) so delete buttons unlock
    addOptsDeferred.reject(new Error('已取消绑定'));
    await flushMicrotasks();
    expect(getDeleteBtns()[0]!.disabled).toBe(false);

    // Trigger 3: deletingPasskeyIds auto-disarms another row's arm while deletion is in-flight
    act(() => {
      getDeleteBtns()[0]!.click();
    });
    expect(getDeleteBtns()[0]!.textContent).toBe('确认移除？');
    act(() => {
      getDeleteBtns()[0]!.click();
    });
    expect(getDeleteBtns()[0]!.textContent).toBe('移除中…');
    // Attempting to arm pk2 while pk1 is deleting immediately auto-disarms via anyPasskeyDeleting
    act(() => {
      getDeleteBtns()[1]!.click();
    });
    expect(getDeleteBtns()[1]!.textContent).toBe('移除');

    // Resolve deletion returning [pk2, pk3]
    currentCreds = [pk2, pk3];
    deletePk1Deferred.resolve({ ok: true });
    await flushMicrotasks();
    expect(getDeleteBtns()).toHaveLength(2);

    // Trigger 4: removed credential auto-disarms even when loginFactorCount remains > 1
    act(() => {
      getDeleteBtns()[0]!.click(); // arm pk2
    });
    expect(getDeleteBtns()[0]!.textContent).toBe('确认移除？');
    currentCreds = [pk1, pk3]; // pk2 disappeared, still 2 passkeys
    const auditRefreshBtn = Array.from(container.querySelectorAll('.cc-card-header button')).find((b) =>
      b.textContent?.includes('刷新'),
    ) as HTMLButtonElement;
    act(() => {
      auditRefreshBtn.click();
    });
    await flushMicrotasks();
    expect(getDeleteBtns().every((b) => b.textContent === '移除')).toBe(true);

    // Trigger 5: loginFactorCount <= 1 auto-disarms & wraps last factor in DisabledHint (strict data-tip XOR title)
    act(() => {
      getDeleteBtns()[0]!.click(); // arm pk1
    });
    expect(getDeleteBtns()[0]!.textContent).toBe('确认移除？');
    currentCreds = [pk1]; // down to 1 login factor
    act(() => {
      auditRefreshBtn.click();
    });
    await flushMicrotasks();

    const hintWrap = container.querySelector<HTMLElement>('.cc-disabled-hint-wrap');
    expect(hintWrap).toBeTruthy();
    expect(hintWrap?.getAttribute('data-tip')).toBe('至少保留一种登录凭证（Passkey 或 TOTP）');
    expect(hintWrap?.getAttribute('title')).toBeNull();
    const lastDeleteBtn = hintWrap?.querySelector<HTMLButtonElement>('button')!;
    expect(lastDeleteBtn).toBeTruthy();
    expect(lastDeleteBtn.disabled).toBe(true);
    expect(lastDeleteBtn.textContent).toBe('移除');
    expect(lastDeleteBtn.getAttribute('title')).toBeNull();
    expect(lastDeleteBtn.getAttribute('data-tip')).toBeNull();

    // Logout failure localizes via formatUiError (never leaks raw English)
    const logoutBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('退出登录'),
    ) as HTMLButtonElement;
    act(() => {
      logoutBtn.click();
    });
    const confirmLogoutBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认退出登录'),
    ) as HTMLButtonElement;
    act(() => {
      confirmLogoutBtn.click();
    });
    await flushMicrotasks();
    expect(onLogout).toHaveBeenCalledTimes(1);
    const errText = container.querySelector('.cc-banner-error')?.textContent ?? '';
    expect(errText).toContain('网络连接异常，请检查网络后重试');
    expect(errText).not.toContain('Failed to fetch');

    // LATEST_HOST_VERSION synced to '0.4.39'
    const settingsSrc = fs.readFileSync(path.resolve(__dirname, './SettingsPage.tsx'), 'utf8');
    expect(settingsSrc).toMatch(/const LATEST_HOST_VERSION = '0\.4\.39';/);
  });

  // =========================================================================
  // 15. WS5 + B2 + B3 — theme.css 6-Theme WCAG AA Contrast, Monochrome Geometry & Zero Forbidden Hexes
  // =========================================================================
  it('15. theme.css enforces B2/B3/6-theme WCAG AA contrast rules, Monochrome 4-8px radius overrides, and zero forbidden legacy hexes in the Round 15 settings block', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8');
    const r15Start = css.indexOf('/* Round 15: SettingsModal, SettingsPage & PWA Install Guide');
    const reducedMotionStart = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    expect(r15Start).toBeGreaterThan(-1);
    expect(reducedMotionStart).toBeGreaterThan(r15Start);
    const r15Block = css.slice(r15Start, reducedMotionStart);

    // B2: light theme .v3-settings-content .cc-banner-green & .cc-wt-setup-status.is-approved use 78% green mix
    expect(r15Block).toMatch(
      /:root\[data-theme='light'\] \.cc-wt-setup-status\.is-approved,\s*:root\[data-theme='light'\] \.v3-settings-content \.cc-banner-green\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--green\)\s*78%,\s*var\(--ink\)\);/,
    );

    // B3: dark theme .cc-btn.is-fail:hover:not(:disabled) inside @media (hover: hover) uses 62% red mix
    const hoverMatch = r15Block.match(
      /@media \(hover: hover\)\s*\{[\s\S]*?:root:not\(\[data-theme='light'\]\) \.cc-btn\.is-fail:hover:not\(:disabled\)\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--red\)\s*62%,\s*var\(--ink\)\);/,
    );
    expect(hoverMatch).toBeTruthy();

    // Dark non-monochrome 70% blue contrast rule
    expect(r15Block).toMatch(
      /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\) \.cc-catalog-more-btn,\s*:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\) \.cc-settings-nav-item\.active \.cc-settings-nav-ic\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--blue\)\s*70%,\s*var\(--ink\)\);/,
    );

    // Light 70% accent-solid & 72% amber contrast rules
    expect(r15Block).toMatch(
      /:root\[data-theme='light'\] \.cc-catalog-more-btn,\s*:root\[data-theme='light'\] \.cc-settings-nav-item\.active \.cc-settings-nav-ic\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--accent-solid\)\s*70%,\s*var\(--ink\)\);/,
    );
    expect(r15Block).toMatch(
      /:root\[data-theme='light'\] \.cc-settings-nav-badge\.is-warn,\s*:root\[data-theme='light'\] \.v3-settings-content \.cc-banner-amber,\s*:root\[data-theme='light'\] \.cc-host-upgrade-text,\s*:root\[data-theme='light'\] \.cc-wt-setup-status\.is-pending\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--amber\)\s*72%,\s*var\(--ink\)\);/,
    );

    // Monochrome 4-8px architectural radius overrides
    expect(r15Block).toMatch(
      /\[data-theme-preset='monochrome'\] \.cc-settings-disclosure,\s*\[data-theme-preset='monochrome'\] \.v3-settings-group\s*\{\s*border-radius:\s*8px;/,
    );
    expect(r15Block).toMatch(
      /\[data-theme-preset='monochrome'\] \.cc-settings-nav-item\s*\{\s*border-radius:\s*6px !important;/,
    );
    expect(r15Block).toMatch(
      /\[data-theme-preset='monochrome'\] \.cc-settings-subtabs,[\s\S]*?\[data-theme-preset='monochrome'\] \.cc-ws-live-pill\s*\{\s*border-radius:\s*6px;/,
    );
    expect(r15Block).toMatch(
      /\[data-theme-preset='monochrome'\] \.cc-settings-subtab,[\s\S]*?\[data-theme-preset='monochrome'\] \.cc-settings-subtab-count\s*\{\s*border-radius:\s*4px;/,
    );

    // Zero forbidden legacy purple hexes or hardcoded rgba(22, 163, 74
    expect(r15Block).not.toMatch(/#a855f7|#c084fc|#7c3aed|rgba\(\s*22\s*,\s*163\s*,\s*74/i);
  });

  // =========================================================================
  // 16. WS5 + N1 — theme.css scroll containment, touch targets, 16px anti-zoom, soft-keyboard & 320px rules
  // =========================================================================
  it('16. theme.css preserves scroll containment, overflow-wrap, coarse-pointer 40-44px targets + 16px anti-zoom, N1 soft-keyboard header padding, 320px nav spacing, and strict placement before prefers-reduced-motion', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8');

    // Base structural scroll containment & overflow-wrap rules
    expect(css).toMatch(
      /\.v3-settings-nav\s*\{[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/,
    );
    expect(css).toMatch(/\.cc-catalog-model-pill\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(css).toMatch(
      /\.v3-settings-content\s*\{[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0;/,
    );

    // Round 15 tail block must sit strictly BEFORE @media (prefers-reduced-motion: reduce)
    const r15Start = css.indexOf('/* Round 15: SettingsModal, SettingsPage & PWA Install Guide');
    const reducedMotionStart = css.lastIndexOf('@media (prefers-reduced-motion: reduce)');
    expect(r15Start).toBeGreaterThan(-1);
    expect(reducedMotionStart).toBeGreaterThan(r15Start);
    const r15Block = css.slice(r15Start, reducedMotionStart);

    // Coarse-pointer 40-44px touch targets & 16px iOS Safari input anti-zoom
    const coarseIdx = r15Block.indexOf('@media (pointer: coarse), (hover: none)');
    expect(coarseIdx).toBeGreaterThan(-1);
    const coarseSlice = r15Block.slice(coarseIdx);
    expect(coarseSlice).toMatch(/\.v3-settings-nav \.cc-settings-nav-item\s*\{[^}]*min-height:\s*44px !important;/);
    expect(coarseSlice).toMatch(/\.cc-settings-subtab\s*\{[^}]*min-height:\s*42px !important;/);
    expect(coarseSlice).toMatch(/\.cc-host-card-actions > button\s*\{[^}]*min-height:\s*40px !important;/);
    expect(coarseSlice).toMatch(/\.cc-catalog-more-btn\s*\{[^}]*min-height:\s*40px !important;/);
    expect(coarseSlice).toMatch(/\.cc-host-tech-details summary\s*\{[^}]*min-height:\s*44px !important;/);
    expect(coarseSlice).toMatch(/\.cc-settings-disclosure-head\s*\{[^}]*min-height:\s*44px !important;/);
    expect(coarseSlice).toMatch(/\.cc-settings-toggle-row\s*\{[^}]*min-height:\s*44px !important;/);
    expect(coarseSlice).toMatch(/\.cc-mini-btn\.cc-audit-clear-btn\s*\{[^}]*min-width:\s*40px !important;[^}]*min-height:\s*40px !important;/);
    expect(coarseSlice).toMatch(/\.v3-settings-content \.cc-input\s*\{[^}]*font-size:\s*16px !important;/);

    // N1 soft-keyboard compact modal header rule
    expect(r15Block).toMatch(
      /html\[data-kb-open='1'\] \.v3-settings-backdrop \.v3-modal-head\s*\{\s*padding:\s*8px 12px !important;\s*\}/,
    );

    // 320px compact nav spacing inside @media (max-width: 360px)
    const narrowIdx = r15Block.indexOf('@media (max-width: 360px)');
    expect(narrowIdx).toBeGreaterThan(-1);
    const narrowSlice = r15Block.slice(narrowIdx);
    expect(narrowSlice).toMatch(
      /\.v3-settings-nav\s*\{[^}]*padding:\s*5px !important;[^}]*gap:\s*3px !important;/,
    );
    expect(narrowSlice).toMatch(
      /\.v3-settings-nav \.cc-settings-nav-title\s*\{[^}]*font-size:\s*10\.5px;/,
    );
  });
});
