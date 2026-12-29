// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import {
  HostOfflineNotifications,
  type HostNotificationItem,
} from '../../components/ui/HostOfflineNotifications';
import { ToastHost, type ToastItem } from '../../components/ui/ToastHost';
import { authApi, type AuthUser } from '../../lib/api';
import { useModalFocus } from '../../lib/useModalFocus';
import { ShortcutsHelpModal } from '../modals/ShortcutsHelpModal';
import { LoginPage } from './LoginPage';

vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: vi.fn(),
  startRegistration: vi.fn(),
}));

const NOW_ISO = '2026-12-28T15:00:00.000Z';

const MOCK_USER: AuthUser = {
  id: 'u_r11',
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

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    keyCode?: number;
    isComposing?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    shiftKey?: boolean;
  } = {},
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

function dispatchPointer(
  target: HTMLElement,
  type: 'pointerover' | 'pointerout',
  pointerType: 'mouse' | 'touch' | 'pen',
  relatedTarget: EventTarget | null = null,
): void {
  const ev = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    relatedTarget,
  });
  Object.defineProperty(ev, 'pointerType', { value: pointerType });
  target.dispatchEvent(ev);
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function submitForm(form: HTMLFormElement): void {
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

function extractBalancedMediaBlocks(css: string, mediaPrelude: string): string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf(mediaPrelude, cursor);
    if (start === -1) break;
    const openBrace = css.indexOf('{', start + mediaPrelude.length);
    if (openBrace === -1) break;
    const between = css.slice(start + mediaPrelude.length, openBrace).trim();
    if (between.length > 0) {
      cursor = start + mediaPrelude.length;
      continue;
    }
    let depth = 1;
    let i = openBrace + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    blocks.push(css.slice(openBrace + 1, i - 1));
    cursor = i;
  }
  return blocks;
}

function extractCssRuleBodies(css: string, selectorRegex: RegExp): string[] {
  const bodies: string[] = [];
  const flags = selectorRegex.flags.includes('g') ? selectorRegex.flags : `${selectorRegex.flags}g`;
  const re = new RegExp(selectorRegex.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const openBrace = css.indexOf('{', match.index + match[0].length - 1);
    if (openBrace === -1) continue;
    let depth = 1;
    let i = openBrace + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    bodies.push(css.slice(openBrace + 1, i - 1));
  }
  return bodies;
}

describe('Round 11 Auth, Notifications, ToastHost & ShortcutsHelpModal Boundaries', () => {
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
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
    vi.mocked(startAuthentication).mockReset();
    vi.mocked(startRegistration).mockReset();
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
    document.documentElement.removeAttribute('data-kb-open');
  });

  describe('1. LoginPage.tsx boundaries', () => {
    it('guards Enter during IME composition (isComposing / keyCode 229) across TOTP login and bootstrap forms while allowing non-IME submit', async () => {
      const loginTotpSpy = vi.spyOn(authApi, 'loginTotp').mockResolvedValue({
        user: MOCK_USER,
        csrfToken: 'csrf_1',
        usedRecoveryCode: false,
      });
      const bootstrapStartSpy = vi.spyOn(authApi, 'bootstrapStart').mockResolvedValue({
        userId: 'u_boot',
        username: 'owner',
        displayName: 'Owner',
        totpSecret: 'JBSWY3DPEHPK3PXP',
        otpauthUri: 'otpauth://totp/CC-AGENT:owner?secret=JBSWY3DPEHPK3PXP',
        challengeId: 'ch_boot',
        webauthnOptions: { challenge: 'abc' },
      });
      const bootstrapCompleteSpy = vi.spyOn(authApi, 'bootstrapComplete').mockResolvedValue({
        user: MOCK_USER,
        csrfToken: 'csrf_boot',
        recoveryCodes: ['ABCD-1234', 'EFGH-5678'],
      });
      const onAuthenticated = vi.fn();

      // Part A: TOTP Login form
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <LoginPage
            bootstrapped
            theme="light"
            onToggleTheme={vi.fn()}
            onAuthenticated={onAuthenticated}
          />,
        );
      });

      const switchToTotpBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('改用 TOTP 验证码'),
      )!;
      act(() => switchToTotpBtn.click());

      const totpForm = container.querySelector('form')!;
      const totpInput = totpForm.querySelector<HTMLInputElement>('input.cc-input')!;
      act(() => setInputValue(totpInput, '123456'));

      const imeComposingEv = dispatchKeyDown(totpInput, 'Enter', { isComposing: true });
      const ime229Ev = dispatchKeyDown(totpInput, 'Enter', { keyCode: 229 });
      expect(imeComposingEv.defaultPrevented).toBe(true);
      expect(ime229Ev.defaultPrevented).toBe(true);
      expect(loginTotpSpy).not.toHaveBeenCalled();

      const normalEnterEv = dispatchKeyDown(totpInput, 'Enter', { isComposing: false, keyCode: 13 });
      expect(normalEnterEv.defaultPrevented).toBe(false);

      await act(async () => {
        submitForm(totpForm);
        await Promise.resolve();
      });
      expect(loginTotpSpy).toHaveBeenCalledTimes(1);
      expect(loginTotpSpy).toHaveBeenCalledWith('123456');
      expect(onAuthenticated).toHaveBeenCalledWith(MOCK_USER);

      // Part B: Bootstrap Step 1 & Step 2 forms
      act(() => {
        root.render(
          <LoginPage
            bootstrapped={false}
            theme="light"
            onToggleTheme={vi.fn()}
            onAuthenticated={onAuthenticated}
          />,
        );
      });

      const bootStep1Form = container.querySelector('form')!;
      const tokenInput = bootStep1Form.querySelector<HTMLInputElement>('input[type="password"]')!;
      act(() => setInputValue(tokenInput, 'boot-token-123'));

      expect(dispatchKeyDown(tokenInput, 'Enter', { isComposing: true }).defaultPrevented).toBe(true);
      expect(dispatchKeyDown(tokenInput, 'Enter', { keyCode: 229 }).defaultPrevented).toBe(true);
      expect(bootstrapStartSpy).not.toHaveBeenCalled();
      expect(dispatchKeyDown(tokenInput, 'Enter', { isComposing: false, keyCode: 13 }).defaultPrevented).toBe(
        false,
      );

      await act(async () => {
        submitForm(bootStep1Form);
        await Promise.resolve();
      });
      expect(bootstrapStartSpy).toHaveBeenCalledTimes(1);

      const bootStep2Form = container.querySelector('form')!;
      const bootTotpInput = bootStep2Form.querySelector<HTMLInputElement>(
        'input[inputmode="numeric"]',
      )!;
      expect(bootTotpInput).toBeTruthy();
      act(() => setInputValue(bootTotpInput, '654321'));

      expect(dispatchKeyDown(bootTotpInput, 'Enter', { isComposing: true }).defaultPrevented).toBe(
        true,
      );
      expect(dispatchKeyDown(bootTotpInput, 'Enter', { keyCode: 229 }).defaultPrevented).toBe(true);
      expect(bootstrapCompleteSpy).not.toHaveBeenCalled();
      expect(
        dispatchKeyDown(bootTotpInput, 'Enter', { isComposing: false, keyCode: 13 }).defaultPrevented,
      ).toBe(false);

      await act(async () => {
        submitForm(bootStep2Form);
        await Promise.resolve();
      });
      expect(bootstrapCompleteSpy).toHaveBeenCalledTimes(1);
    });

    it('enforces synchronous double-submit protection (inFlightRef) for TOTP, Passkey, and Bootstrap submissions', async () => {
      const totpDeferred = createDeferred<{
        user: AuthUser;
        csrfToken: string;
        usedRecoveryCode: boolean;
      }>();
      const loginTotpSpy = vi
        .spyOn(authApi, 'loginTotp')
        .mockImplementationOnce(() => totpDeferred.promise)
        .mockResolvedValueOnce({
          user: MOCK_USER,
          csrfToken: 'csrf_retry',
          usedRecoveryCode: false,
        });

      const passkeyDeferred = createDeferred<{ challengeId: string; options: unknown }>();
      const passkeyOptionsSpy = vi
        .spyOn(authApi, 'loginPasskeyOptions')
        .mockImplementationOnce(() => passkeyDeferred.promise);
      const passkeyVerifySpy = vi.spyOn(authApi, 'loginPasskeyVerify').mockResolvedValue({
        user: MOCK_USER,
        csrfToken: 'csrf_pk',
      });
      vi.mocked(startAuthentication).mockResolvedValue({ id: 'cred_1' } as never);

      const onAuthenticated = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <LoginPage
            bootstrapped
            theme="dark"
            onToggleTheme={vi.fn()}
            onAuthenticated={onAuthenticated}
          />,
        );
      });

      // Rapid double click on Passkey login button in same tick
      const passkeyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('使用 Passkey 登录'),
      )!;
      act(() => {
        passkeyBtn.click();
        passkeyBtn.click();
      });
      expect(passkeyOptionsSpy).toHaveBeenCalledTimes(1);
      expect(passkeyBtn.getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        passkeyDeferred.resolve({ challengeId: 'ch_1', options: { challenge: 'xyz' } });
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(passkeyVerifySpy).toHaveBeenCalledTimes(1);
      expect(onAuthenticated).toHaveBeenCalledTimes(1);

      // Switch to TOTP mode and fire two synchronous form submits before promise resolves
      const switchToTotpBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('改用 TOTP 验证码'),
      )!;
      act(() => switchToTotpBtn.click());

      const form = container.querySelector('form')!;
      const input = form.querySelector<HTMLInputElement>('input.cc-input')!;
      act(() => setInputValue(input, '123456'));

      act(() => {
        submitForm(form);
        submitForm(form);
      });
      expect(loginTotpSpy).toHaveBeenCalledTimes(1);

      // Reject first in-flight request -> inFlightRef resets so next submit works
      await act(async () => {
        totpDeferred.reject(new Error('temporary error'));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[role="alert"]')).toBeTruthy();

      await act(async () => {
        submitForm(form);
        await Promise.resolve();
      });
      expect(loginTotpSpy).toHaveBeenCalledTimes(2);
      expect(onAuthenticated).toHaveBeenCalledTimes(2);
    });

    it('renders error banner with role="alert" / aria-live="assertive", links aria-invalid & aria-describedby, and clears stale errors on mode switch', async () => {
      vi.spyOn(authApi, 'loginTotp').mockRejectedValue(new Error('验证码无效'));
      vi.spyOn(authApi, 'loginPasskeyOptions').mockRejectedValue(new Error('Passkey 不可用'));

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <LoginPage
            bootstrapped
            theme="light"
            onToggleTheme={vi.fn()}
            onAuthenticated={vi.fn()}
          />,
        );
      });

      // Trigger error in Passkey mode -> verify assertive alert banner
      const passkeyBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('使用 Passkey 登录'),
      )!;
      await act(async () => {
        passkeyBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const passkeyAlert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(passkeyAlert).toBeTruthy();
      expect(passkeyAlert?.getAttribute('aria-live')).toBe('assertive');

      // Switching Passkey -> TOTP clears stale error
      const toTotpBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('改用 TOTP 验证码'),
      )!;
      act(() => toTotpBtn.click());
      expect(container.querySelector('[role="alert"]')).toBeNull();

      const totpForm = container.querySelector('form')!;
      const totpInput = totpForm.querySelector<HTMLInputElement>('input.cc-input')!;
      expect(totpInput.getAttribute('aria-invalid')).toBeNull();
      expect(totpInput.getAttribute('aria-describedby')).toBeNull();

      // Trigger TOTP error -> verify aria-invalid + aria-describedby linking to error container
      act(() => setInputValue(totpInput, '000000'));
      await act(async () => {
        submitForm(totpForm);
        await Promise.resolve();
        await Promise.resolve();
      });

      const totpAlert = container.querySelector<HTMLElement>('[role="alert"]');
      expect(totpAlert).toBeTruthy();
      expect(totpAlert?.getAttribute('aria-live')).toBe('assertive');
      expect(totpInput.getAttribute('aria-invalid')).toBe('true');

      const describedById = totpInput.getAttribute('aria-describedby');
      expect(describedById).toBeTruthy();
      const errorWrap = document.getElementById(describedById!);
      expect(errorWrap).toBeTruthy();
      expect(errorWrap?.contains(totpAlert)).toBe(true);

      // Switching TOTP -> Passkey clears stale error banner
      const backToPasskeyBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button'),
      ).find((b) => b.textContent?.includes('返回 Passkey 登录'))!;
      act(() => backToPasskeyBtn.click());
      expect(container.querySelector('[role="alert"]')).toBeNull();
    });

    it('enforces Bootstrap TOTP inputMode/autoComplete/whitespace-stripping and stepBackConfirm two-step guard disarming on Passkey rebind or bootstrap complete', async () => {
      vi.spyOn(authApi, 'bootstrapStart').mockResolvedValue({
        userId: 'u_boot_2',
        username: 'owner',
        displayName: 'Owner',
        totpSecret: 'JBSWY3DPEHPK3PXP',
        otpauthUri: 'otpauth://totp/CC-AGENT:owner?secret=JBSWY3DPEHPK3PXP',
        challengeId: 'ch_boot_2',
        webauthnOptions: { challenge: 'reg-challenge' },
      });
      const bootstrapCompleteSpy = vi
        .spyOn(authApi, 'bootstrapComplete')
        .mockRejectedValueOnce(new Error('动态码过期'))
        .mockResolvedValueOnce({
          user: MOCK_USER,
          csrfToken: 'csrf_done',
          recoveryCodes: ['AAAA-1111', 'BBBB-2222'],
        });
      vi.mocked(startRegistration).mockResolvedValue({ id: 'pk_bound_1' } as never);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <LoginPage
            bootstrapped={false}
            theme="light"
            onToggleTheme={vi.fn()}
            onAuthenticated={vi.fn()}
          />,
        );
      });

      const advanceToStep2 = async () => {
        const form1 = container.querySelector('form')!;
        const tokenInput = form1.querySelector<HTMLInputElement>('input[type="password"]')!;
        act(() => setInputValue(tokenInput, 'valid-bootstrap-token'));
        await act(async () => {
          submitForm(form1);
          await Promise.resolve();
        });
      };

      await advanceToStep2();

      const totpInput = container.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
      expect(totpInput).toBeTruthy();
      expect(totpInput.getAttribute('inputmode')).toBe('numeric');
      expect(totpInput.getAttribute('autocomplete')).toBe('one-time-code');

      // Whitespace-only input keeps submit button disabled
      act(() => setInputValue(totpInput, '   \t  '));
      const submitBtn = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(submitBtn.disabled).toBe(true);

      // Without Passkey bound, clicking 上一步 immediately returns to Step 1
      const stepBackUnbound = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('上一步'),
      )!;
      act(() => stepBackUnbound.click());
      expect(container.querySelector('input[type="password"]')).toBeTruthy();

      // Re-enter Step 2 and bind Passkey
      await advanceToStep2();

      const bindBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('绑定 Passkey'),
      )!;
      await act(async () => {
        bindBtn.click();
        await Promise.resolve();
      });
      expect(bindBtn.textContent).toContain('已绑定 · 重新绑定');

      // First click on 上一步 arms two-step guard without leaving Step 2
      const getStepBackBtn = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) =>
            b.textContent?.includes('上一步') || b.textContent?.includes('确认放弃已绑 Passkey'),
        )!;

      act(() => getStepBackBtn().click());
      expect(getStepBackBtn().textContent).toContain('确认放弃已绑 Passkey？');
      expect(getStepBackBtn().className).toContain('cc-btn-danger');
      expect(container.querySelector('input[inputmode="numeric"]')).toBeTruthy();

      // Re-binding Passkey disarms stepBackConfirm
      await act(async () => {
        bindBtn.click();
        await Promise.resolve();
      });
      expect(getStepBackBtn().textContent).toContain('上一步');
      expect(getStepBackBtn().className).not.toContain('cc-btn-danger');

      // Arm again, then submit bootstrap with pasted whitespace-padded TOTP -> disarms stepBackConfirm & strips whitespace
      act(() => getStepBackBtn().click());
      expect(getStepBackBtn().textContent).toContain('确认放弃已绑 Passkey？');

      const step2Form = container.querySelector('form')!;
      const step2Totp = step2Form.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
      act(() => setInputValue(step2Totp, ' 123 456 '));

      await act(async () => {
        submitForm(step2Form);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(bootstrapCompleteSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          totpCode: '123456',
          challengeId: 'ch_boot_2',
          passkeyResponse: { id: 'pk_bound_1' },
        }),
      );
      expect(getStepBackBtn().textContent).toContain('上一步');
      expect(getStepBackBtn().className).not.toContain('cc-btn-danger');

      // Second test: arm + second click completes step back to Step 1
      act(() => getStepBackBtn().click());
      expect(getStepBackBtn().textContent).toContain('确认放弃已绑 Passkey？');
      act(() => getStepBackBtn().click());
      expect(container.querySelector('input[type="password"]')).toBeTruthy();

      // Re-enter Step 2, bind Passkey, arm stepBack, and succeed bootstrapComplete -> transitions cleanly to recovery codes
      await advanceToStep2();
      const bindBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('绑定 Passkey'),
      )!;
      await act(async () => {
        bindBtn2.click();
        await Promise.resolve();
      });
      act(() => getStepBackBtn().click());
      expect(getStepBackBtn().textContent).toContain('确认放弃已绑 Passkey？');

      const step2FormFinal = container.querySelector('form')!;
      const step2TotpFinal = step2FormFinal.querySelector<HTMLInputElement>(
        'input[inputmode="numeric"]',
      )!;
      act(() => setInputValue(step2TotpFinal, ' 789\t012 '));
      await act(async () => {
        submitForm(step2FormFinal);
        await Promise.resolve();
      });
      expect(bootstrapCompleteSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ totpCode: '789012' }),
      );
      expect(container.textContent).toContain('保存一次性恢复码');
      expect(container.textContent).toContain('AAAA-1111');
    });
  });

  describe('2. ToastHost.tsx boundaries', () => {
    it('tracks mouse hover and keyboard focus independently so leaving only one keeps toast paused and leaving both resumes cleanly', () => {
      vi.useFakeTimers();
      const onDismiss = vi.fn();
      const item: ToastItem = {
        id: 101,
        message: '会话已结案',
        tone: 'success',
        undo: vi.fn(),
        durationMs: 2000,
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const outsideBtn = document.createElement('button');
      outsideBtn.type = 'button';
      outsideBtn.textContent = 'external';
      document.body.appendChild(outsideBtn);

      const root = mountRoot(container);
      act(() => {
        root.render(<ToastHost toasts={[item]} onDismiss={onDismiss} />);
      });

      const toastEl = container.querySelector<HTMLElement>('.v3-toast')!;
      const undoBtn = toastEl.querySelector<HTMLButtonElement>('.v3-toast-actions .cc-btn-sm')!;
      const closeBtn = toastEl.querySelector<HTMLButtonElement>('.v3-toast-close')!;

      // Let 500ms elapse before pausing
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      // Enter with mouse AND move keyboard focus onto Undo button
      act(() => {
        dispatchPointer(toastEl, 'pointerover', 'mouse', outsideBtn);
        undoBtn.focus();
      });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      // Mouse leaves while Undo button still holds keyboard focus -> MUST remain paused
      act(() => {
        dispatchPointer(toastEl, 'pointerout', 'mouse', outsideBtn);
      });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      // Moving focus between Undo and Close buttons inside the SAME toast stays focused -> MUST remain paused
      act(() => {
        closeBtn.focus();
      });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      // Mouse enters again, then focus blurs to outside button -> still hovered, MUST remain paused
      act(() => {
        dispatchPointer(toastEl, 'pointerover', 'mouse', outsideBtn);
        outsideBtn.focus();
      });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      // Mouse leaves -> neither hovered nor focused, timer resumes for remaining ~1500ms
      act(() => {
        dispatchPointer(toastEl, 'pointerout', 'mouse', outsideBtn);
      });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(onDismiss).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(onDismiss).toHaveBeenCalledWith(101);
    });

    it('does not pause or get stuck on touch/pen pointerEnter events', () => {
      vi.useFakeTimers();
      const onDismiss = vi.fn();
      const toasts: ToastItem[] = [
        { id: 201, message: '已复制链接', tone: 'info', durationMs: 1200 },
        { id: 202, message: '已刷新目录', tone: 'success', durationMs: 1200 },
      ];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<ToastHost toasts={toasts} onDismiss={onDismiss} />);
      });

      const rows = Array.from(container.querySelectorAll<HTMLElement>('.v3-toast'));
      expect(rows).toHaveLength(2);

      act(() => {
        dispatchPointer(rows[0]!, 'pointerover', 'touch', document.body);
        dispatchPointer(rows[1]!, 'pointerover', 'pen', document.body);
      });

      act(() => {
        vi.advanceTimersByTime(1300);
      });
      expect(onDismiss).toHaveBeenCalledWith(201);
      expect(onDismiss).toHaveBeenCalledWith(202);
      expect(onDismiss).toHaveBeenCalledTimes(2);
    });

    it('groups Undo Button and .v3-toast-close inside atomic .v3-toast-actions, invokes undo + dismiss, and applies alert vs status roles', () => {
      const onDismiss = vi.fn();
      const onUndo = vi.fn();
      const toasts: ToastItem[] = [
        { id: 301, message: '同步失败：网络中断', tone: 'error', undo: onUndo, durationMs: 8500 },
        { id: 302, message: '已置顶会话', tone: 'success', durationMs: 5000 },
        { id: 303, message: '正在后台检查更新', tone: 'info', durationMs: 5000 },
      ];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<ToastHost toasts={toasts} onDismiss={onDismiss} />);
      });

      const rows = Array.from(container.querySelectorAll<HTMLElement>('.v3-toast'));
      expect(rows).toHaveLength(3);

      // Error toast uses assertive role="alert"; success/info use polite role="status"
      expect(rows[0]!.getAttribute('role')).toBe('alert');
      expect(rows[0]!.getAttribute('aria-live')).toBe('assertive');
      expect(rows[1]!.getAttribute('role')).toBe('status');
      expect(rows[1]!.getAttribute('aria-live')).toBe('polite');
      expect(rows[2]!.getAttribute('role')).toBe('status');
      expect(rows[2]!.getAttribute('aria-live')).toBe('polite');

      // Atomic .v3-toast-actions wraps both Undo button and close button
      const actionsWrap = rows[0]!.querySelector<HTMLElement>('.v3-toast-actions');
      expect(actionsWrap).toBeTruthy();
      const undoBtn = actionsWrap?.querySelector<HTMLButtonElement>('button.cc-btn-sm');
      const closeBtn = actionsWrap?.querySelector<HTMLButtonElement>('button.v3-toast-close');
      expect(undoBtn).toBeTruthy();
      expect(closeBtn).toBeTruthy();
      expect(actionsWrap?.children).toHaveLength(2);

      // Clicking Undo dismisses toast and invokes undo callback
      act(() => {
        undoBtn!.click();
      });
      expect(onDismiss).toHaveBeenCalledTimes(1);
      expect(onDismiss).toHaveBeenCalledWith(301);
      expect(onUndo).toHaveBeenCalledTimes(1);
    });

    it('enforces max-3 visible toast cap by evicting oldest non-sticky while preserving sticky toasts without infinite render loops', () => {
      const dismissedLog: number[] = [];

      function ToastCapHarness() {
        const [toasts, setToasts] = useState<ToastItem[]>([
          { id: 1, message: '持久连接告警', tone: 'error', durationMs: 8500, sticky: true },
          { id: 2, message: '普通提示 A', tone: 'info', durationMs: 5000 },
          { id: 3, message: '普通提示 B', tone: 'info', durationMs: 5000 },
          { id: 4, message: '普通提示 C', tone: 'info', durationMs: 5000 },
          { id: 5, message: '普通提示 D', tone: 'success', durationMs: 5000 },
        ]);
        return (
          <div>
            <span data-testid="state-ids">{toasts.map((t) => t.id).join(',')}</span>
            <ToastHost
              toasts={toasts}
              onDismiss={(id) => {
                dismissedLog.push(id);
                setToasts((prev) => prev.filter((item) => item.id !== id));
              }}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<ToastCapHarness />);
      });

      // Oldest non-sticky overflow (id: 2) evicted; sticky (id: 1) preserved in state; strictly 3 rendered
      expect(dismissedLog).toEqual([2]);
      expect(container.querySelector('[data-testid="state-ids"]')?.textContent).toBe('1,3,4,5');
      expect(container.querySelectorAll('.v3-toast')).toHaveLength(3);

      // Dismiss the 3 visible non-sticky toasts -> preserved sticky toast #1 resurfaces intact
      for (let i = 0; i < 3; i += 1) {
        const closeBtns = container.querySelectorAll<HTMLButtonElement>('.v3-toast-close');
        act(() => {
          closeBtns[closeBtns.length - 1]!.click();
        });
      }
      expect(container.querySelector('[data-testid="state-ids"]')?.textContent).toBe('1');
      expect(container.querySelectorAll('.v3-toast')).toHaveLength(1);
      expect(container.querySelector('.v3-toast-msg')?.textContent).toBe('持久连接告警');

      // Non-mutating callback re-rendered with fresh arrays must NOT loop or double-evict
      const nonMutatingDismiss = vi.fn();
      const fourToasts: ToastItem[] = [
        { id: 10, message: 'T1', tone: 'info', durationMs: 5000 },
        { id: 11, message: 'T2', tone: 'info', durationMs: 5000 },
        { id: 12, message: 'T3', tone: 'info', durationMs: 5000 },
        { id: 13, message: 'T4', tone: 'info', durationMs: 5000 },
      ];
      act(() => {
        root.render(<ToastHost toasts={[...fourToasts]} onDismiss={nonMutatingDismiss} />);
      });
      act(() => {
        root.render(<ToastHost toasts={[...fourToasts]} onDismiss={nonMutatingDismiss} />);
      });
      expect(nonMutatingDismiss).toHaveBeenCalledTimes(1);
      expect(nonMutatingDismiss).toHaveBeenCalledWith(10);
    });
  });

  describe('3. HostOfflineNotifications.tsx boundaries', () => {
    it('renders compact banner on mobile/coarse with multi-host recovery and offline count formatting and assertive vs polite roles', () => {
      restoreViewport?.();
      restoreViewport = mockViewport(375, 'coarse');
      const onDismiss = vi.fn();
      const onOpenHostSettings = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Multi-host simultaneous recovery (N2)
      const multiRecovery: HostNotificationItem[] = [
        {
          id: 'rec_1',
          hostId: 'h1',
          hostName: 'mac-studio',
          kind: 'recovered',
          detectedAt: NOW_ISO,
        },
        {
          id: 'rec_2',
          hostId: 'h2',
          hostName: 'win-gpu-01',
          kind: 'recovered',
          detectedAt: NOW_ISO,
        },
        {
          id: 'rec_3',
          hostId: 'h3',
          hostName: 'linux-ci',
          kind: 'recovered',
          detectedAt: NOW_ISO,
        },
      ];

      act(() => {
        root.render(
          <HostOfflineNotifications
            notifications={multiRecovery}
            onDismiss={onDismiss}
            onOpenHostSettings={onOpenHostSettings}
          />,
        );
      });

      const stack = container.querySelector('.v3-host-notify-stack.is-compact-banner');
      expect(stack).toBeTruthy();
      const recoveryCard = container.querySelector<HTMLElement>('.v3-host-notify-compact');
      expect(recoveryCard?.getAttribute('role')).toBe('status');
      expect(recoveryCard?.getAttribute('aria-live')).toBe('polite');
      expect(recoveryCard?.getAttribute('data-host-notify-kind')).toBe('recovered');
      expect(container.querySelector('.v5-notify-compact-title')?.textContent).toBe('远端主机已恢复');
      expect(container.querySelector('.v5-notify-compact-host')?.textContent).toBe(
        '3 台 · mac-studio…',
      );
      expect(container.querySelector('div.v5-notify-compact-body.is-static')).toBeTruthy();

      // Multi-host offline alerts (with a recovery preceding offline items)
      const mixedAlerts: HostNotificationItem[] = [
        multiRecovery[0]!,
        {
          id: 'off_1',
          hostId: 'h_off_1',
          hostName: 'win-build',
          kind: 'offline',
          detectedAt: NOW_ISO,
        },
        {
          id: 'off_2',
          hostId: 'h_off_2',
          hostName: 'mac-mini',
          kind: 'offline',
          detectedAt: NOW_ISO,
        },
      ];

      act(() => {
        root.render(
          <HostOfflineNotifications
            notifications={mixedAlerts}
            onDismiss={onDismiss}
            onOpenHostSettings={onOpenHostSettings}
          />,
        );
      });

      const offlineCard = container.querySelector<HTMLElement>('.v3-host-notify-compact');
      expect(offlineCard?.getAttribute('role')).toBe('alert');
      expect(offlineCard?.getAttribute('aria-live')).toBe('assertive');
      expect(offlineCard?.getAttribute('data-host-notify-kind')).toBe('offline');
      expect(container.querySelector('.v5-notify-compact-title')?.textContent).toBe('远端主机已掉线');
      expect(container.querySelector('.v5-notify-compact-host')?.textContent).toBe(
        '2 台 · win-build…',
      );

      const compactBodyBtn = container.querySelector<HTMLButtonElement>('button.v5-notify-compact-body')!;
      expect(compactBodyBtn).toBeTruthy();
      act(() => compactBodyBtn.click());
      expect(onDismiss).toHaveBeenCalledWith(mixedAlerts[1]);
      expect(onOpenHostSettings).toHaveBeenCalledTimes(1);

      onDismiss.mockClear();
      const closeBtn = container.querySelector<HTMLButtonElement>('.v3-host-notify-close')!;
      act(() => closeBtn.click());
      expect(onDismiss).toHaveBeenCalledTimes(3);

      // Landscape coarse device (932px > 860px) still uses compact banner
      restoreViewport?.();
      restoreViewport = mockViewport(932, 'coarse', 430);
      act(() => {
        window.dispatchEvent(new Event('resize'));
      });
      expect(container.querySelector('.v3-host-notify-stack.is-compact-banner')).toBeTruthy();
    });

    it('caps desktop stack to 3 cards prioritizing offline alerts over recoveries with overflow controls, zero focus theft, and zero Escape hijacking', () => {
      const onDismiss = vi.fn();
      const onOpenHostSettings = vi.fn();

      const anchorInput = document.createElement('input');
      anchorInput.setAttribute('data-testid', 'external-anchor');
      document.body.appendChild(anchorInput);
      anchorInput.focus();
      expect(document.activeElement).toBe(anchorInput);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const fiveMixed: HostNotificationItem[] = [
        { id: 'r1', hostId: 'h1', hostName: 'rec-alpha', kind: 'recovered', detectedAt: NOW_ISO },
        { id: 'r2', hostId: 'h2', hostName: 'rec-beta', kind: 'recovered', detectedAt: NOW_ISO },
        { id: 'o1', hostId: 'h3', hostName: 'off-one', kind: 'offline', detectedAt: NOW_ISO },
        { id: 'r3', hostId: 'h4', hostName: 'rec-gamma', kind: 'recovered', detectedAt: NOW_ISO },
        { id: 'o2', hostId: 'h5', hostName: 'off-two', kind: 'offline', detectedAt: NOW_ISO },
      ];

      act(() => {
        root.render(
          <HostOfflineNotifications
            notifications={fiveMixed}
            onDismiss={onDismiss}
            onOpenHostSettings={onOpenHostSettings}
          />,
        );
      });

      // Zero focus theft
      expect(document.activeElement).toBe(anchorInput);

      // Desktop 3-card cap prioritizes both offline alerts before first recovery
      const cards = Array.from(container.querySelectorAll<HTMLElement>('.v3-host-notify-card'));
      expect(cards).toHaveLength(3);
      expect(cards.map((c) => c.getAttribute('data-host-notify-kind'))).toEqual([
        'offline',
        'offline',
        'recovered',
      ]);
      expect(cards[0]!.getAttribute('role')).toBe('alert');
      expect(cards[0]!.getAttribute('aria-live')).toBe('assertive');
      expect(cards[0]!.textContent).toContain('off-one');
      expect(cards[1]!.textContent).toContain('off-two');
      expect(cards[2]!.getAttribute('role')).toBe('status');
      expect(cards[2]!.getAttribute('aria-live')).toBe('polite');
      expect(cards[2]!.textContent).toContain('rec-alpha');

      // Overflow summary without hidden offline alerts
      const overflow = container.querySelector<HTMLElement>('.v3-host-notify-overflow');
      expect(overflow?.getAttribute('role')).toBe('status');
      expect(overflow?.textContent).toContain('还有 2 条主机通知');
      expect(overflow?.textContent).not.toContain('含');

      // When hidden items include an offline alert, overflow summary reports hidden offline count
      const fourOfflineOneRec: HostNotificationItem[] = [
        { id: 'r1', hostId: 'h1', hostName: 'rec-alpha', kind: 'recovered', detectedAt: NOW_ISO },
        { id: 'o1', hostId: 'h2', hostName: 'off-1', kind: 'offline', detectedAt: NOW_ISO },
        { id: 'o2', hostId: 'h3', hostName: 'off-2', kind: 'offline', detectedAt: NOW_ISO },
        { id: 'o3', hostId: 'h4', hostName: 'off-3', kind: 'offline', detectedAt: NOW_ISO },
        { id: 'o4', hostId: 'h5', hostName: 'off-4', kind: 'offline', detectedAt: NOW_ISO },
      ];
      act(() => {
        root.render(
          <HostOfflineNotifications
            notifications={fourOfflineOneRec}
            onDismiss={onDismiss}
            onOpenHostSettings={onOpenHostSettings}
          />,
        );
      });
      expect(document.activeElement).toBe(anchorInput);
      expect(container.querySelector('.v3-host-notify-overflow-text')?.textContent).toContain(
        '还有 2 条主机通知（含 1 条离线）',
      );

      // Zero Escape hijacking
      const escEv = dispatchKeyDown(window, 'Escape');
      expect(escEv.defaultPrevented).toBe(false);
      expect(onDismiss).not.toHaveBeenCalled();

      // Overflow actions: 查看全部 & 全部关闭
      const overflowBtns = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v3-host-notify-overflow-actions button'),
      );
      expect(overflowBtns).toHaveLength(2);
      act(() => overflowBtns[0]!.click());
      expect(onOpenHostSettings).toHaveBeenCalledTimes(1);

      act(() => overflowBtns[1]!.click());
      expect(onDismiss).toHaveBeenCalledTimes(5);
    });
  });

  describe('4. ShortcutsHelpModal.tsx boundaries', () => {
    it('isolates two-stage Escape on focused non-empty search, guards IME Escape, and avoids ghost trap when blurred or empty', () => {
      const onClose = vi.fn();

      const opener = document.createElement('button');
      opener.type = 'button';
      opener.textContent = '快捷键帮助';
      document.body.appendChild(opener);
      opener.focus();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<ShortcutsHelpModal open onClose={onClose} />);
      });

      const searchInput = container.querySelector<HTMLInputElement>('.v3-shortcuts-search-bar input')!;
      expect(searchInput).toBeTruthy();

      // Focus input and type a query -> data-escape-trap="true"
      act(() => {
        searchInput.focus();
        setInputValue(searchInput, 'Diff');
      });
      expect(searchInput.getAttribute('data-escape-trap')).toBe('true');

      const matchCount = container.querySelector<HTMLElement>('.v3-shortcuts-match-count');
      expect(matchCount?.getAttribute('role')).toBe('status');
      expect(matchCount?.getAttribute('aria-live')).toBe('polite');
      expect(matchCount?.textContent).toMatch(/匹配 \d+ 项/);

      // IME composing Escape (isComposing and keyCode 229) must NOT close modal or clear query
      act(() => {
        dispatchKeyDown(searchInput, 'Escape', { isComposing: true });
        dispatchKeyDown(searchInput, 'Escape', { keyCode: 229 });
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(searchInput.value).toBe('Diff');

      // 1st non-IME Escape clears query and keeps modal open
      act(() => {
        const esc1 = dispatchKeyDown(searchInput, 'Escape');
        expect(esc1.defaultPrevented).toBe(true);
      });
      expect(searchInput.value).toBe('');
      expect(searchInput.getAttribute('data-escape-trap')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // 2nd Escape closes modal cleanly
      act(() => {
        const esc2 = dispatchKeyDown(searchInput, 'Escape');
        expect(esc2.defaultPrevented).toBe(true);
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Closing restores focus to opener
      act(() => {
        root.render(<ShortcutsHelpModal open={false} onClose={onClose} />);
      });
      expect(document.activeElement).toBe(opener);

      // Blurred search input with non-empty query has NO ghost data-escape-trap -> Escape closes immediately
      onClose.mockClear();
      act(() => {
        root.render(<ShortcutsHelpModal open onClose={onClose} />);
      });
      const input2 = container.querySelector<HTMLInputElement>('.v3-shortcuts-search-bar input')!;
      const closeBtn = container.querySelector<HTMLButtonElement>('.v3-modal-close-btn')!;
      act(() => {
        input2.focus();
        setInputValue(input2, 'Diff');
      });
      expect(input2.getAttribute('data-escape-trap')).toBe('true');

      act(() => {
        closeBtn.focus();
      });
      expect(input2.getAttribute('data-escape-trap')).toBeNull();

      act(() => {
        const escBlurred = dispatchKeyDown(closeBtn, 'Escape');
        expect(escBlurred.defaultPrevented).toBe(true);
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Focused search input with empty query closes immediately on first Escape
      onClose.mockClear();
      act(() => {
        root.render(<ShortcutsHelpModal open={false} onClose={onClose} />);
      });
      act(() => {
        root.render(<ShortcutsHelpModal open onClose={onClose} />);
      });
      const input3 = container.querySelector<HTMLInputElement>('.v3-shortcuts-search-bar input')!;
      act(() => {
        input3.focus();
      });
      expect(input3.value).toBe('');
      expect(input3.getAttribute('data-escape-trap')).toBeNull();
      act(() => {
        dispatchKeyDown(input3, 'Escape');
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('renders empty match state with .cc-mini-btn.v3-shortcuts-reset-btn, live role="status" count, and returns focus to search input on reset', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<ShortcutsHelpModal open onClose={vi.fn()} />);
      });

      const searchInput = container.querySelector<HTMLInputElement>('.v3-shortcuts-search-bar input')!;
      act(() => {
        searchInput.focus();
        setInputValue(searchInput, 'no-such-shortcut-xyz');
      });

      const matchCount = container.querySelector<HTMLElement>('.v3-shortcuts-match-count');
      expect(matchCount?.getAttribute('role')).toBe('status');
      expect(matchCount?.textContent).toContain('匹配 0 项');

      const resetBtn = container.querySelector<HTMLButtonElement>(
        'button.cc-mini-btn.v3-shortcuts-reset-btn',
      )!;
      expect(resetBtn).toBeTruthy();
      expect(resetBtn.textContent).toContain('清空搜索');

      act(() => {
        resetBtn.focus();
        resetBtn.click();
      });
      expect(searchInput.value).toBe('');
      expect(document.activeElement).toBe(searchInput);
      expect(container.querySelector('.v3-shortcuts-grid')).toBeTruthy();
    });

    it('yields Escape to a higher z-index or later DOM-order topmost modal without closing ShortcutsHelpModal underneath', () => {
      const onCloseShortcuts = vi.fn();
      const onCloseTop = vi.fn();

      function StackedHarness({ mode }: { mode: 'higher-z' | 'later-dom' }) {
        const [topOpen, setTopOpen] = useState(true);
        const topCardRef = useRef<HTMLDivElement | null>(null);
        useModalFocus({
          open: topOpen,
          containerRef: topCardRef,
          onClose: () => {
            onCloseTop();
            setTopOpen(false);
          },
        });
        const topModal = topOpen ? (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="上层模态框"
            className="v3-modal-backdrop"
            style={mode === 'higher-z' ? { zIndex: 180 } : { zIndex: 120 }}
          >
            <div ref={topCardRef} tabIndex={-1} className="v3-modal-card">
              <button type="button">上层按钮</button>
            </div>
          </div>
        ) : null;

        return mode === 'higher-z' ? (
          <>
            {topModal}
            <ShortcutsHelpModal open onClose={onCloseShortcuts} />
          </>
        ) : (
          <>
            <ShortcutsHelpModal open onClose={onCloseShortcuts} />
            {topModal}
          </>
        );
      }

      // Case A: Top modal is EARLIER in DOM but has higher z-index (180 > 120)
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<StackedHarness key="higher-z" mode="higher-z" />);
      });
      const shortcutsBackdropA = container.querySelector<HTMLElement>('.v3-shortcuts-backdrop')!;
      shortcutsBackdropA.style.zIndex = '120';

      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onCloseTop).toHaveBeenCalledTimes(1);
      expect(onCloseShortcuts).not.toHaveBeenCalled();

      // Case B: Equal z-index (120 === 120) where top modal is LATER in DOM order
      onCloseTop.mockClear();
      onCloseShortcuts.mockClear();
      act(() => {
        root.render(<StackedHarness key="later-dom" mode="later-dom" />);
      });
      const shortcutsBackdropB = container.querySelector<HTMLElement>('.v3-shortcuts-backdrop')!;
      shortcutsBackdropB.style.zIndex = '120';

      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onCloseTop).toHaveBeenCalledTimes(1);
      expect(onCloseShortcuts).not.toHaveBeenCalled();

      // Now that the topmost modal closed, next Escape closes ShortcutsHelpModal cleanly
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onCloseShortcuts).toHaveBeenCalledTimes(1);
    });
  });

  describe('5. theme.css CSS contract assertions (Round 11 B1-B5 & N2-N4)', () => {
    const cssPath = path.resolve(__dirname, '../../styles/theme.css');
    const rawCss = fs.readFileSync(cssPath, 'utf8');
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

    it('B1 + N4: omits unscoped html[data-kb-open] .v3-toast-host under <=860px, includes overlay/dock-scoped kb rules and >=861px coarse landscape kb clearance', () => {
      const mobile860Blocks = extractBalancedMediaBlocks(css, '@media (max-width: 860px)');
      const mobileOrCoarseBlocks = extractBalancedMediaBlocks(
        css,
        '@media (max-width: 860px), (hover: none), (pointer: coarse)',
      );
      expect(mobile860Blocks.length).toBeGreaterThan(0);
      expect(mobileOrCoarseBlocks.length).toBeGreaterThan(0);

      // No unscoped `html[data-kb-open='1'] .v3-toast-host` in any <=860px or mobile/coarse block
      const unscopedKbToastRe = /(?:^|[{},;\n])\s*html\[data-kb-open=['"]1['"]\]\s+\.v3-toast-host\b/;
      for (const block of [...mobile860Blocks, ...mobileOrCoarseBlocks]) {
        expect(unscopedKbToastRe.test(block)).toBe(false);
      }

      const combinedMobileCoarse = mobileOrCoarseBlocks.join('\n');
      expect(combinedMobileCoarse).toContain(
        "html[data-overlay-open='1'][data-kb-open='1'] .v3-toast-host",
      );
      expect(combinedMobileCoarse).toContain('body.v3-mobile-dock-open .v3-toast-host');
      expect(combinedMobileCoarse).toContain(
        "html[data-kb-open='1'] body.v3-mobile-dock-open .v3-toast-host",
      );

      // >= 861px coarse landscape keyboard clearance (N4)
      const coarseLandscapeBlocks = extractBalancedMediaBlocks(
        css,
        '@media (min-width: 861px) and (hover: none), (min-width: 861px) and (pointer: coarse)',
      );
      expect(coarseLandscapeBlocks.length).toBeGreaterThan(0);
      const combinedCoarseLandscape = coarseLandscapeBlocks.join('\n');
      expect(combinedCoarseLandscape).toContain("html[data-kb-open='1'] .v3-toast-host");
      expect(combinedCoarseLandscape).toContain('var(--kb-inset, 0px)');
      expect(combinedCoarseLandscape).toContain('var(--composer-h');
    });

    it('B2 + N3: defines atomic .v3-toast-actions layout and <=420px .v3-toast-msg flex without standalone .v3-toast .cc-btn-sm margin-left: auto', () => {
      const actionsBodies = extractCssRuleBodies(css, /\.v3-toast-actions\s*\{/);
      expect(actionsBodies.length).toBeGreaterThan(0);
      const actionsJoined = actionsBodies.join('\n');
      expect(actionsJoined).toMatch(/margin-left:\s*auto\s*;/);
      expect(actionsJoined).toMatch(/flex-shrink:\s*0\s*;/);

      const narrow420Blocks = extractBalancedMediaBlocks(css, '@media (max-width: 420px)');
      expect(narrow420Blocks.length).toBeGreaterThan(0);
      const narrow420Joined = narrow420Blocks.join('\n');
      const msgBodies = extractCssRuleBodies(narrow420Joined, /\.v3-toast-msg\s*\{/);
      expect(msgBodies.join('\n')).toMatch(/flex:\s*1\s+1\s+170px\s*;/);

      // Ensure no standalone `.v3-toast .cc-btn-sm` rule carries `margin-left: auto`
      const toastBtnBodies = extractCssRuleBodies(css, /\.v3-toast\s+\.cc-btn-sm\s*\{/);
      for (const body of toastBtnBodies) {
        expect(body).not.toMatch(/margin-left:\s*auto/);
      }
    });

    it('B4 + B5 + N2 + N3: enforces 44px touch targets for reset/compact-body/toast-close/host-notify-close and safe-area-inset-right on compact host banner', () => {
      const mobileOrCoarseJoined = extractBalancedMediaBlocks(
        css,
        '@media (max-width: 860px), (hover: none), (pointer: coarse)',
      ).join('\n');

      // B4: .cc-mini-btn.v3-shortcuts-reset-btn uses min-height: 44px !important
      const resetBodies = extractCssRuleBodies(
        mobileOrCoarseJoined,
        /\.cc-mini-btn\.v3-shortcuts-reset-btn\s*\{/,
      );
      expect(resetBodies.length).toBeGreaterThan(0);
      expect(resetBodies.join('\n')).toMatch(/min-height:\s*44px\s*!important/);

      // B5: .v3-host-notify-stack.is-compact-banner applies env(safe-area-inset-right) under coarse/landscape query
      const compactBannerBodies = extractCssRuleBodies(
        mobileOrCoarseJoined,
        /\.v3-host-notify-stack\.is-compact-banner\s*\{/,
      );
      expect(compactBannerBodies.length).toBeGreaterThan(0);
      expect(compactBannerBodies.join('\n')).toContain('env(safe-area-inset-right');

      // N2: .v5-notify-compact-body has min-height: 44px
      const compactBodyRules = extractCssRuleBodies(
        mobileOrCoarseJoined,
        /\.v5-notify-compact-body\s*\{/,
      );
      expect(compactBodyRules.length).toBeGreaterThan(0);
      expect(compactBodyRules.join('\n')).toMatch(/min-height:\s*44px\s*;/);

      // N2 + N3: coarse pointer close buttons reach 44px
      const coarseOnlyJoined = extractBalancedMediaBlocks(
        css,
        '@media (hover: none), (pointer: coarse)',
      ).join('\n');
      expect(coarseOnlyJoined.length).toBeGreaterThan(0);

      const toastCloseBodies = extractCssRuleBodies(coarseOnlyJoined, /\.v3-toast-close\s*\{/);
      expect(toastCloseBodies.length).toBeGreaterThan(0);
      expect(toastCloseBodies.join('\n')).toMatch(/width:\s*44px\s*;/);
      expect(toastCloseBodies.join('\n')).toMatch(/height:\s*44px\s*;/);
      expect(toastCloseBodies.join('\n')).toMatch(/min-height:\s*44px\s*;/);

      const hostCloseBodies = extractCssRuleBodies(
        coarseOnlyJoined,
        /\.v3-modal-close-btn\.v3-host-notify-close\s*\{/,
      );
      expect(hostCloseBodies.length).toBeGreaterThan(0);
      expect(hostCloseBodies.join('\n')).toMatch(/width:\s*44px\s*!important/);
      expect(hostCloseBodies.join('\n')).toMatch(/height:\s*44px\s*!important/);
      expect(hostCloseBodies.join('\n')).toMatch(/min-height:\s*44px\s*!important/);
    });
  });
});
