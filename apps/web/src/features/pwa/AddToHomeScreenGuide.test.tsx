// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AddToHomeScreenGuide } from './AddToHomeScreenGuide';
import {
  PWA_INSTALL_LOADING_DELAY_MS,
  disposePwaInstallPrompt,
  getPwaInstallPromptSnapshot,
  initPwaInstallPrompt,
  resetPwaInstallPromptForTest,
  triggerPwaInstall,
  type BeforeInstallPromptEvent,
} from './installPrompt';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('AddToHomeScreenGuide & startup installPrompt store', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let originalMatchMedia: typeof window.matchMedia | undefined;
  let originalClipboard: Clipboard | undefined;
  let originalIsSecureContext: PropertyDescriptor | undefined;

  const mountGuide = () => {
    if (root) {
      act(() => {
        root?.unmount();
      });
    }
    container.innerHTML = '';
    root = createRoot(container);
    act(() => {
      root!.render(<AddToHomeScreenGuide />);
    });
  };

  const unmountGuide = () => {
    if (!root) return;
    act(() => {
      root?.unmount();
    });
    root = null;
  };

  const findInstallButton = () =>
    Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent?.includes('立即安装应用') || btn.textContent?.includes('安装中…'),
    ) as HTMLButtonElement | undefined;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetPwaInstallPromptForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    originalMatchMedia = window.matchMedia;
    originalClipboard = navigator.clipboard;
    originalIsSecureContext = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    Object.defineProperty(window, 'isSecureContext', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockReturnValue({ matches: false }),
    });
  });

  afterEach(() => {
    unmountGuide();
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
    document.body.innerHTML = '';
  });

  it('captures beforeinstallprompt at page boot before the guide mounts and renders manual steps + copy URL', async () => {
    initPwaInstallPrompt();
    const { event } = createInstallEvent();
    window.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);

    mountGuide();

    const installBtn = findInstallButton();
    expect(installBtn).toBeTruthy();
    expect(installBtn?.disabled).toBe(false);
    expect(container.textContent).toContain('手机 / 桌面安装指南');
    expect(container.textContent).toContain(window.location.origin);

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    const copyBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('复制'),
    ) as HTMLButtonElement;
    expect(copyBtn).toBeTruthy();

    await act(async () => {
      copyBtn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(window.location.origin);
    expect(copyBtn.textContent).toContain('已复制');
  });

  it('keeps Empty state with manual instructions when no install event has arrived', () => {
    initPwaInstallPrompt();
    mountGuide();

    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('点击安装图标');
    expect(container.textContent).toContain('手机 / 桌面安装指南');
  });

  it('invokes prompt() synchronously on click, enforces 0-150ms silent lock, and stays locked across collapse/reopen', async () => {
    vi.useFakeTimers();
    initPwaInstallPrompt();
    const { event, promptSpy, promptDeferred, choiceDeferred } = createInstallEvent();
    window.dispatchEvent(event);

    mountGuide();
    const btn = findInstallButton()!;
    expect(btn).toBeTruthy();

    act(() => {
      btn.click();
    });

    // Prompt must be called synchronously before the first await, and button locks immediately without spinner
    expect(promptSpy).toHaveBeenCalledTimes(1);
    const lockedBtn = findInstallButton()!;
    expect(lockedBtn.disabled).toBe(true);
    expect(lockedBtn.textContent).toContain('立即安装应用');
    expect(lockedBtn.querySelector('.cc-btn-spinner')).toBeNull();
    expect(lockedBtn.getAttribute('aria-busy')).toBeNull();

    // Duplicate click while locked does nothing
    act(() => {
      lockedBtn.click();
    });
    expect(promptSpy).toHaveBeenCalledTimes(1);

    // 149ms: still in silent lock window
    act(() => {
      vi.advanceTimersByTime(PWA_INSTALL_LOADING_DELAY_MS - 1);
    });
    expect(findInstallButton()?.textContent).toContain('立即安装应用');
    expect(findInstallButton()?.querySelector('.cc-btn-spinner')).toBeNull();

    // Collapse & remount while still installing: remains locked and does not re-consume event
    unmountGuide();
    mountGuide();
    expect(findInstallButton()?.disabled).toBe(true);
    expect(promptSpy).toHaveBeenCalledTimes(1);

    // Crossing 150ms boundary reveals loading indicator
    act(() => {
      vi.advanceTimersByTime(1);
    });
    const loadingBtn = findInstallButton()!;
    expect(loadingBtn.disabled).toBe(true);
    expect(loadingBtn.textContent).toContain('安装中…');
    expect(loadingBtn.querySelector('.cc-btn-spinner')).toBeTruthy();
    expect(loadingBtn.getAttribute('aria-busy')).toBe('true');

    // Collapsing and reopening after 150ms preserves loading lock
    unmountGuide();
    mountGuide();
    const remountedLoadingBtn = findInstallButton()!;
    expect(remountedLoadingBtn.disabled).toBe(true);
    expect(remountedLoadingBtn.textContent).toContain('安装中…');

    promptDeferred.resolve();
    choiceDeferred.resolve({ outcome: 'accepted' });
    await flushMicrotasks();

    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('已确认安装，正在将 CC-AGENT 添加到桌面 / 主屏幕。');
    expect(container.textContent).toContain('已完成应用安装！');
  });

  it('clears the 150ms loading timer when install settles early before 150ms', async () => {
    vi.useFakeTimers();
    initPwaInstallPrompt();
    const { event, promptDeferred, choiceDeferred } = createInstallEvent();
    window.dispatchEvent(event);

    mountGuide();
    act(() => {
      findInstallButton()!.click();
    });

    act(() => {
      vi.advanceTimersByTime(50);
    });
    promptDeferred.resolve();
    choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();

    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('已取消浏览器安装弹窗');

    // Advancing past 150ms must not revive loading UI
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(findInstallButton()).toBeUndefined();
  });

  it('handles dismissed and rejected prompts with localized Chinese feedback and restores in-place retry on new event', async () => {
    initPwaInstallPrompt();
    const first = createInstallEvent();
    window.dispatchEvent(first.event);
    mountGuide();

    act(() => {
      findInstallButton()!.click();
    });
    first.promptDeferred.resolve();
    first.choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();

    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('已取消浏览器安装弹窗，后续仍可通过浏览器菜单随时安装。');

    // New event restores native install button in place
    const second = createInstallEvent({
      promptImpl: () => Promise.reject(new Error('Prompt blocked by browser policy')),
    });
    act(() => {
      window.dispatchEvent(second.event);
    });
    expect(findInstallButton()).toBeTruthy();

    act(() => {
      findInstallButton()!.click();
    });
    await flushMicrotasks();

    expect(second.promptSpy).toHaveBeenCalledTimes(1);
    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('唤起浏览器安装弹窗失败，请改用浏览器菜单手动安装');

    // Another fresh event restores retry even after failure, and clicking clears old error
    const third = createInstallEvent();
    act(() => {
      window.dispatchEvent(third.event);
    });
    const retryBtn = findInstallButton()!;
    expect(retryBtn).toBeTruthy();
    expect(retryBtn.disabled).toBe(false);

    act(() => {
      retryBtn.click();
    });
    expect(third.promptSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('唤起浏览器安装弹窗失败');
  });

  it('keeps only the latest event on burst dispatches and prevents stale request writeback from clearing a newer event', async () => {
    initPwaInstallPrompt();
    const first = createInstallEvent();
    const second = createInstallEvent();
    window.dispatchEvent(first.event);
    window.dispatchEvent(second.event);

    mountGuide();
    act(() => {
      findInstallButton()!.click();
    });

    // Only the latest event (second) was consumed
    expect(first.promptSpy).not.toHaveBeenCalled();
    expect(second.promptSpy).toHaveBeenCalledTimes(1);

    // While second is still in-flight, a third event arrives
    const third = createInstallEvent();
    act(() => {
      window.dispatchEvent(third.event);
    });
    expect(findInstallButton()?.disabled).toBe(true);

    // Second resolves as dismissed — must NOT wipe out third
    second.promptDeferred.resolve();
    second.choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();

    const retryBtn = findInstallButton();
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.disabled).toBe(false);

    act(() => {
      retryBtn!.click();
    });
    expect(third.promptSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps a newer event clickable when an in-flight request resolves accepted before appinstalled', async () => {
    initPwaInstallPrompt();
    const first = createInstallEvent();
    window.dispatchEvent(first.event);

    mountGuide();
    act(() => {
      findInstallButton()!.click();
    });
    expect(first.promptSpy).toHaveBeenCalledTimes(1);
    expect(findInstallButton()?.disabled).toBe(true);

    // A newer beforeinstallprompt (B) arrives while request A is still in-flight
    const second = createInstallEvent();
    act(() => {
      window.dispatchEvent(second.event);
    });
    expect(findInstallButton()?.disabled).toBe(true);
    expect(second.promptSpy).not.toHaveBeenCalled();

    // Request A resolves as accepted while appinstalled has NOT fired yet:
    // B must remain usable instead of being blocked by installed=true
    first.promptDeferred.resolve();
    first.choiceDeferred.resolve({ outcome: 'accepted' });
    await flushMicrotasks();

    const restoredBtn = findInstallButton();
    expect(restoredBtn).toBeTruthy();
    expect(restoredBtn?.disabled).toBe(false);
    expect(container.textContent).not.toContain('已完成应用安装！');

    // Clicking B invokes prompt() exactly once and locks against duplicate clicks
    act(() => {
      restoredBtn!.click();
    });
    expect(second.promptSpy).toHaveBeenCalledTimes(1);
    const lockedSecondBtn = findInstallButton()!;
    expect(lockedSecondBtn.disabled).toBe(true);
    act(() => {
      lockedSecondBtn.click();
    });
    expect(second.promptSpy).toHaveBeenCalledTimes(1);

    // appinstalled still clears any newly buffered event and invalidates in-flight B
    const third = createInstallEvent();
    act(() => {
      window.dispatchEvent(third.event);
      window.dispatchEvent(new Event('appinstalled'));
    });
    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('已完成应用安装！');
    expect(container.textContent).toContain('已成功安装到主屏幕 / 桌面，可从应用图标独立打开。');

    second.promptDeferred.resolve();
    second.choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();
    expect(findInstallButton()).toBeUndefined();
    expect(third.promptSpy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('已成功安装到主屏幕 / 桌面，可从应用图标独立打开。');
  });

  it('handles appinstalled while unmounted, invalidates slower in-flight requests, and restores entry on a later event', async () => {
    vi.useFakeTimers();
    initPwaInstallPrompt();

    // Case 1: appinstalled arrives while guide is NOT mounted
    const preEvent = createInstallEvent();
    window.dispatchEvent(preEvent.event);
    window.dispatchEvent(new Event('appinstalled'));

    mountGuide();
    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('已成功安装到主屏幕 / 桌面，可从应用图标独立打开。');
    expect(container.textContent).toContain('已完成应用安装！');

    // Case 2: new beforeinstallprompt restores entry after appinstalled
    const active = createInstallEvent();
    act(() => {
      window.dispatchEvent(active.event);
    });
    expect(findInstallButton()).toBeTruthy();
    expect(container.textContent).not.toContain('已成功安装到主屏幕');

    // Start install, then appinstalled fires BEFORE old request settles
    act(() => {
      findInstallButton()!.click();
    });
    expect(active.promptSpy).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event('appinstalled'));
    });
    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('已成功安装到主屏幕 / 桌面，可从应用图标独立打开。');

    // Timer must have been cleared by appinstalled
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(findInstallButton()).toBeUndefined();

    // Old request rejects/settles late — must be ignored and must not overwrite installed notice
    active.promptDeferred.reject(new Error('stale rejection after appinstalled'));
    await flushMicrotasks();
    expect(container.textContent).toContain('已成功安装到主屏幕 / 桌面，可从应用图标独立打开。');
    expect(container.textContent).not.toContain('唤起浏览器安装弹窗失败');

    // New event after appinstalled restores button even if another old request settles later
    const beforeNew = createInstallEvent();
    act(() => {
      window.dispatchEvent(beforeNew.event);
    });
    act(() => {
      findInstallButton()!.click();
    });
    act(() => {
      window.dispatchEvent(new Event('appinstalled'));
    });

    const recovered = createInstallEvent();
    act(() => {
      window.dispatchEvent(recovered.event);
    });

    // Old request resolves as accepted AFTER appinstalled + new event — must NOT hide restored button
    beforeNew.promptDeferred.resolve();
    beforeNew.choiceDeferred.resolve({ outcome: 'accepted' });
    await flushMicrotasks();

    const restoredBtn = findInstallButton();
    expect(restoredBtn).toBeTruthy();
    expect(restoredBtn?.disabled).toBe(false);
    act(() => {
      restoredBtn!.click();
    });
    expect(recovered.promptSpy).toHaveBeenCalledTimes(1);
  });

  it('hides native install button in standalone mode and cleans up listeners on HMR dispose', () => {
    const dispose1 = initPwaInstallPrompt();
    const dispose2 = initPwaInstallPrompt();
    expect(dispose1).toBe(dispose2);

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query === '(display-mode: standalone)',
      })),
    });

    const standaloneEvent = createInstallEvent();
    window.dispatchEvent(standaloneEvent.event);
    mountGuide();

    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('当前已运行在独立 PWA（Standalone）模式下');
    expect(container.textContent).toContain('手机 / 桌面安装指南');

    unmountGuide();
    disposePwaInstallPrompt();

    const afterDisposeEvent = createInstallEvent();
    window.dispatchEvent(afterDisposeEvent.event);
    expect(afterDisposeEvent.event.defaultPrevented).toBe(false);
  });

  it('localizes prompt/userChoice failures via formatUiError, clears late loading timer, and dismisses error/notice banners', async () => {
    vi.useFakeTimers();
    initPwaInstallPrompt();
    const first = createInstallEvent();
    window.dispatchEvent(first.event);
    mountGuide();

    act(() => {
      findInstallButton()!.click();
    });
    act(() => {
      vi.advanceTimersByTime(PWA_INSTALL_LOADING_DELAY_MS);
    });
    expect(findInstallButton()?.textContent).toContain('安装中…');

    // Failure from userChoice rejection after >150ms must localize the reason and clear loading UI
    first.promptDeferred.resolve();
    await flushMicrotasks();
    first.choiceDeferred.reject(new Error('Failed to fetch'));
    await flushMicrotasks();

    expect(findInstallButton()).toBeUndefined();
    expect(container.querySelector('.cc-banner-error')?.textContent).toContain(
      '网络连接异常，请检查网络后重试',
    );
    expect(container.querySelector('.cc-btn-spinner')).toBeNull();
    expect(container.textContent).toContain('手机 / 桌面安装指南');
    expect(container.textContent).toContain('点击安装图标');

    // The 150ms timer must not resurrect loading UI after settling with an error
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(container.querySelector('.cc-btn-spinner')).toBeNull();
    expect(findInstallButton()).toBeUndefined();

    const errorClose = container.querySelector<HTMLButtonElement>('.cc-banner-error .cc-banner-close');
    expect(errorClose).toBeTruthy();
    act(() => {
      errorClose!.click();
    });
    expect(container.querySelector('.cc-banner-error')).toBeNull();

    // AbortError maps to friendly Chinese timeout/cancel copy
    const aborted = createInstallEvent({
      promptImpl: () =>
        Promise.reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })),
    });
    act(() => {
      window.dispatchEvent(aborted.event);
    });
    act(() => {
      findInstallButton()!.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('.cc-banner-error')?.textContent).toContain(
      '请求超时或已取消，请稍后重试',
    );

    // Chinese error reason is preserved verbatim instead of replaced by the generic fallback
    const chineseErr = createInstallEvent({
      promptImpl: () => Promise.reject(new Error('浏览器策略阻止了安装')),
    });
    act(() => {
      window.dispatchEvent(chineseErr.event);
    });
    act(() => {
      findInstallButton()!.click();
    });
    await flushMicrotasks();
    expect(container.querySelector('.cc-banner-error')?.textContent).toContain('浏览器策略阻止了安装');

    // Dismissed prompt shows notice, and dismissing notice banner is fully wired
    const dismissed = createInstallEvent();
    act(() => {
      window.dispatchEvent(dismissed.event);
    });
    act(() => {
      findInstallButton()!.click();
    });
    dismissed.promptDeferred.resolve();
    await flushMicrotasks();
    dismissed.choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();
    expect(container.textContent).toContain('已取消浏览器安装弹窗');
    const infoClose = container.querySelector<HTMLButtonElement>('.cc-banner-info .cc-banner-close');
    expect(infoClose).toBeTruthy();
    act(() => {
      infoClose!.click();
    });
    expect(container.textContent).not.toContain('已取消浏览器安装弹窗');
    expect(container.querySelector('.cc-banner-info .cc-banner-close')).toBeNull();
    expect(container.textContent).toContain('手机 / 桌面安装指南');
  });

  it('prevents a stale rejected request writeback from clearing a newer event and retries it in place', async () => {
    vi.useFakeTimers();
    initPwaInstallPrompt();
    const first = createInstallEvent();
    window.dispatchEvent(first.event);
    mountGuide();

    act(() => {
      findInstallButton()!.click();
    });
    expect(first.promptSpy).toHaveBeenCalledTimes(1);

    // Newer event arrives while first request is still in-flight
    const second = createInstallEvent();
    act(() => {
      window.dispatchEvent(second.event);
    });
    expect(findInstallButton()?.disabled).toBe(true);

    // First rejects after >150ms: error shown, but newer event must remain clickable in place
    act(() => {
      vi.advanceTimersByTime(PWA_INSTALL_LOADING_DELAY_MS);
    });
    first.promptDeferred.resolve();
    await flushMicrotasks();
    first.choiceDeferred.reject(new Error('Failed to fetch'));
    await flushMicrotasks();

    expect(container.querySelector('.cc-banner-error')?.textContent).toContain(
      '网络连接异常，请检查网络后重试',
    );
    const retryBtn = findInstallButton();
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.disabled).toBe(false);

    act(() => {
      retryBtn!.click();
    });
    expect(second.promptSpy).toHaveBeenCalledTimes(1);
    expect(first.promptSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.cc-banner-error')).toBeNull();

    second.promptDeferred.resolve();
    await flushMicrotasks();
    second.choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();
    expect(container.textContent).toContain('已取消浏览器安装弹窗');
  });

  it('does not queue install requests without an event (offline fallback), preserves manual path, and keeps wrap-enabled CTA', async () => {
    initPwaInstallPrompt();
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: false,
      installed: false,
    });

    // No browser event available: triggering install is a no-op and is never queued
    await triggerPwaInstall();
    expect(getPwaInstallPromptSnapshot()).toMatchObject({
      canInstall: false,
      installing: false,
      installed: false,
      notice: null,
      error: null,
    });

    mountGuide();
    expect(findInstallButton()).toBeUndefined();
    expect(container.textContent).toContain('手机 / 桌面安装指南');

    // Browser event makes the native CTA available while preserving narrow-screen flex wrapping
    const event = createInstallEvent();
    act(() => {
      window.dispatchEvent(event.event);
    });
    const btn = findInstallButton()!;
    expect(btn).toBeTruthy();
    const ctaRow = btn.parentElement as HTMLDivElement;
    expect(ctaRow.style.display).toBe('flex');
    expect(ctaRow.style.flexWrap).toBe('wrap');

    // Duplicate programmatic trigger while installing must not queue or invoke a second prompt
    act(() => {
      btn.click();
    });
    await triggerPwaInstall();
    expect(event.promptSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('手机 / 桌面安装指南');

    // Settling dismissed keeps manual instructions; no automatic queued replay without a new event
    event.promptDeferred.resolve();
    await flushMicrotasks();
    event.choiceDeferred.resolve({ outcome: 'dismissed' });
    await flushMicrotasks();
    expect(container.textContent).toContain('已取消浏览器安装弹窗');
    expect(container.textContent).toContain('手机 / 桌面安装指南');
    await triggerPwaInstall();
    expect(event.promptSpy).toHaveBeenCalledTimes(1);
    expect(findInstallButton()).toBeUndefined();
  });
});
