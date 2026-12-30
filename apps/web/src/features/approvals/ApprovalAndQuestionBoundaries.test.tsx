// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api';
import { useBackDismiss } from '../../lib/mobileTouch';
import {
  DockedQuestionTray,
  type DockedQuestionDescriptor,
} from '../workbench/composer/DockedQuestionTray';
import {
  QuestionCard,
  type QuestionDraftState,
  type StructuredQuestionAnswerPayload,
} from '../workbench/timeline/StructuredCards';
import { ApprovalCard, ApprovalSheet, type ApprovalItem } from './ApprovalSheet';

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mockViewport(width: number, pointer: 'fine' | 'coarse'): () => void {
  const origWidthDesc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
  const origMatchMediaDesc = Object.getOwnPropertyDescriptor(window, 'matchMedia');

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      const matches =
        pointer === 'fine'
          ? query.includes('pointer: fine') || query.includes('hover: hover')
          : query.includes('pointer: coarse') ||
            query.includes('hover: none') ||
            query.includes('max-width');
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
    if (origWidthDesc) {
      Object.defineProperty(window, 'innerWidth', origWidthDesc);
    }
    if (origMatchMediaDesc) {
      Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
    }
  };
}

function mockNavigatorPlatform(platform: string, userAgent: string): () => void {
  const origPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
  const origUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  const origUserAgentData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');

  Object.defineProperty(navigator, 'platform', {
    configurable: true,
    value: platform,
  });
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  });
  Object.defineProperty(navigator, 'userAgentData', {
    configurable: true,
    value: undefined,
  });

  return () => {
    if (origPlatform) {
      Object.defineProperty(navigator, 'platform', origPlatform);
    } else {
      delete (navigator as { platform?: string }).platform;
    }
    if (origUserAgent) {
      Object.defineProperty(navigator, 'userAgent', origUserAgent);
    } else {
      delete (navigator as { userAgent?: string }).userAgent;
    }
    if (origUserAgentData) {
      Object.defineProperty(navigator, 'userAgentData', origUserAgentData);
    } else {
      delete (navigator as { userAgentData?: unknown }).userAgentData;
    }
  };
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: { keyCode?: number; isComposing?: boolean; metaKey?: boolean; ctrlKey?: boolean } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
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

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeApproval(overrides: Partial<ApprovalItem> = {}): ApprovalItem {
  const now = new Date().toISOString();
  return {
    id: 'apr_r4_1',
    taskId: 'task_r4_1',
    sessionId: 'ses_r4_1',
    hostId: 'host_r4_1',
    harness: 'codex',
    category: 'shell_command',
    title: '允许执行部署脚本',
    commandText: 'pnpm --filter @cc-agent/web build',
    filePath: null,
    rawInputJson: { cmd: 'pnpm --filter @cc-agent/web build' },
    status: 'pending',
    decisionNote: null,
    requestedAt: now,
    resolvedAt: null,
    ...overrides,
  };
}

describe('Round 4 Approval, Question & Back-Dismiss Boundaries', () => {
  let restoreViewport: (() => void) | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    restoreViewport = mockViewport(1280, 'fine');
    document.body.innerHTML = '';
    document.body.className = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    restoreViewport?.();
    restoreViewport = null;
    document.body.innerHTML = '';
    document.body.className = '';
  });

  describe('useBackDismiss busy sentinel re-arming (mobileTouch.ts)', () => {
    it('retains entry and re-arms sentinel when busy onClose returns false, then dismisses cleanly once settled', () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const onCloseAttempts: boolean[] = [];

      function BusyOverlayHost() {
        const [open, setOpen] = useState(true);
        const [busy, setBusy] = useState(true);
        useBackDismiss(
          open,
          () => {
            onCloseAttempts.push(busy);
            if (busy) return false;
            setOpen(false);
            return true;
          },
          'busy-overlay',
        );
        return (
          <div>
            <span data-testid="status">{open ? 'open' : 'closed'}</span>
            <button type="button" data-testid="settle" onClick={() => setBusy(false)}>
              settle
            </button>
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => root.render(<BusyOverlayHost />));
      expect(container.querySelector('[data-testid="status"]')?.textContent).toBe('open');
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // Back swipe while busy: refuses dismissal, keeps stack entry, pushes a fresh sentinel
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onCloseAttempts).toEqual([true]);
      expect(container.querySelector('[data-testid="status"]')?.textContent).toBe('open');
      expect(pushSpy).toHaveBeenCalledTimes(2);

      // Settle busy state, then a subsequent Back swipe cleanly dismisses the overlay
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="settle"]')!.click();
      });
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onCloseAttempts).toEqual([true, false]);
      expect(container.querySelector('[data-testid="status"]')?.textContent).toBe('closed');
      expect(pushSpy).toHaveBeenCalledTimes(2);

      // Stack is drained; another popstate does not invoke the closed overlay again
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onCloseAttempts).toEqual([true, false]);

      act(() => root.unmount());
    });

    it('keeps stacked overlay A uninvoked when top overlay B returns false, and keeps A armed after B dismisses', () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const closeA = vi.fn();
      const closeB = vi.fn();

      function StackedHost() {
        const [openA, setOpenA] = useState(true);
        const [openB, setOpenB] = useState(true);
        const [busyB, setBusyB] = useState(true);

        useBackDismiss(
          openA,
          () => {
            closeA();
            setOpenA(false);
            return true;
          },
          'overlay-a',
        );
        useBackDismiss(
          openB,
          () => {
            closeB(busyB);
            if (busyB) return false;
            setOpenB(false);
            return true;
          },
          'overlay-b',
        );

        return (
          <div>
            <span data-testid="state">{`A=${openA ? 1 : 0},B=${openB ? 1 : 0}`}</span>
            <button type="button" data-testid="unbusy-b" onClick={() => setBusyB(false)}>
              unbusy B
            </button>
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => root.render(<StackedHost />));
      const stateText = () => container.querySelector('[data-testid="state"]')?.textContent;
      expect(stateText()).toBe('A=1,B=1');
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // Pop #1 while B is busy: B absorbs Back, A is NOT called, sentinel re-armed
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(closeB).toHaveBeenCalledTimes(1);
      expect(closeB).toHaveBeenLastCalledWith(true);
      expect(closeA).not.toHaveBeenCalled();
      expect(stateText()).toBe('A=1,B=1');
      expect(pushSpy).toHaveBeenCalledTimes(2);

      // Unbusy B; Pop #2 dismisses B and re-arms sentinel for A
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="unbusy-b"]')!.click();
      });
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(closeB).toHaveBeenCalledTimes(2);
      expect(closeB).toHaveBeenLastCalledWith(false);
      expect(closeA).not.toHaveBeenCalled();
      expect(stateText()).toBe('A=1,B=0');
      expect(pushSpy).toHaveBeenCalledTimes(3);

      // Pop #3 dismisses A cleanly
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(closeA).toHaveBeenCalledTimes(1);
      expect(stateText()).toBe('A=0,B=0');

      act(() => root.unmount());
    });
  });

  describe('DockedQuestionTray & QuestionCard busy lock, focus handoff, pill structure & ARIA', () => {
    it('locks collapse button, Escape, Back gesture, and 一键选建议项 while submitting, then shows inline error with draft preserved on rejection', async () => {
      vi.useFakeTimers();
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const pendingSubmit = createDeferred<void>();
      const onSubmit = vi.fn<
        (descriptor: DockedQuestionDescriptor, payload: StructuredQuestionAnswerPayload) => Promise<void>
      >(() => pendingSubmit.promise);

      const desc: DockedQuestionDescriptor = {
        key: 'r4:busy-lock-1',
        blockId: 'ap-r4-busy-lock-1',
        source: 'approval',
        approvalId: 'apr_busy_1',
        harness: 'codex',
        questions: [
          {
            id: 'q_deploy',
            header: '部署策略',
            question: '请选择本次发布方式？',
            options: [
              { label: '灰度发布（推荐）', description: '先切 10% 流量' },
              { label: '全量发布', description: '直接切换全部实例' },
            ],
          },
          {
            id: 'q_notify',
            header: '通知方式',
            question: '发布后是否发送值班通知？',
            options: [{ label: '发送通知' }, { label: '暂不通知' }],
          },
        ],
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DockedQuestionTray question={desc} onSubmit={onSubmit} />);
      });

      const initialPushCount = pushSpy.mock.calls.length;
      expect(initialPushCount).toBe(1);

      // Select option 2 on question 1
      const radios = container.querySelectorAll<HTMLInputElement>('input[type="radio"]');
      expect(radios.length).toBe(2);
      act(() => {
        radios[1]!.click();
      });
      expect(radios[1]!.checked).toBe(true);

      // Trigger submission (stays in-flight)
      const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('提交'),
      );
      expect(submitBtn).toBeTruthy();
      act(() => {
        submitBtn!.click();
      });

      const collapseBtn = container.querySelector<HTMLButtonElement>('.v3-q-collapse-btn');
      const recBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('一键选建议项'),
      );
      const card = container.querySelector<HTMLElement>('.v3-question-card');
      expect(collapseBtn?.disabled).toBe(true);
      expect(recBtn?.disabled).toBe(true);
      expect(card).toBeTruthy();

      // Escape inside QuestionCard must NOT collapse while submitting
      act(() => {
        dispatchKeyDown(card!, 'Escape');
      });
      expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();
      expect(container.querySelector('.v3-q-collapsed-pill')).toBeNull();

      // Mobile Back (popstate) must return false, re-arm sentinel, and keep tray expanded
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();
      expect(container.querySelector('.v3-q-collapsed-pill')).toBeNull();
      expect(pushSpy.mock.calls.length).toBe(initialPushCount + 1);

      // Reject in-flight submission -> inline error banner renders and draft stays intact
      await act(async () => {
        pendingSubmit.reject(new Error('宿主机暂时不可达'));
        await Promise.resolve();
      });

      const errorBanner = container.querySelector<HTMLElement>('.v3-q-submit-error');
      expect(errorBanner).not.toBeNull();
      expect(errorBanner?.getAttribute('role')).toBe('alert');
      expect(errorBanner?.textContent).toContain('宿主机暂时不可达');

      // Draft preserved & buttons re-enabled
      const radioAfter = container.querySelectorAll<HTMLInputElement>('input[type="radio"]');
      expect(radioAfter[1]!.checked).toBe(true);
      expect(container.querySelector<HTMLButtonElement>('.v3-q-collapse-btn')?.disabled).toBe(false);
      expect(
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes('一键选建议项'),
        )?.disabled,
      ).toBe(false);

      // Once settled, popstate cleanly collapses tray and shows preserved draft count
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(container.querySelector('.v3-q-collapsed-pill')).not.toBeNull();
      expect(container.querySelector('.v3-q-collapsed-meta')?.textContent).toContain('已选 1/2');

      act(() => root.unmount());
    });

    it('restores focus deterministically on Escape/收起/expand, links aria-controls/aria-expanded, and exposes collapsed pill structure', () => {
      const desc: DockedQuestionDescriptor = {
        key: 'r4:focus-pill-1',
        blockId: 'ap-r4-focus-pill-1',
        source: 'approval',
        approvalId: 'apr_focus_1',
        harness: 'codex',
        questions: [
          {
            id: 'q_title',
            question: '确认 [灰度方案 v2](/work/rollout-v2.md) 的切换窗口？',
            options: [{ label: '今晚 22:00' }, { label: '明早 10:00' }],
          },
          {
            id: 'q_second',
            header: '回滚阈值',
            question: '错误率超过多少触发自动回滚？',
            options: [{ label: '1%' }, { label: '5%' }],
          },
        ],
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(<DockedQuestionTray question={desc} onSubmit={vi.fn(async () => {})} />);
      });

      const expandedTray = container.querySelector<HTMLElement>('.v3-docked-question-tray');
      const collapseBtn = container.querySelector<HTMLButtonElement>('.v3-q-collapse-btn');
      const card = container.querySelector<HTMLElement>('.v3-question-card');
      expect(expandedTray).not.toBeNull();
      expect(collapseBtn).not.toBeNull();
      expect(card).not.toBeNull();

      const trayPanelId = expandedTray!.id;
      expect(trayPanelId.length).toBeGreaterThan(0);
      expect(collapseBtn!.getAttribute('aria-expanded')).toBe('true');
      expect(collapseBtn!.getAttribute('aria-controls')).toBe(trayPanelId);

      // IME-guarded Escape must NOT collapse
      act(() => {
        card!.focus();
        dispatchKeyDown(card!, 'Escape', { keyCode: 229 });
        dispatchKeyDown(card!, 'Escape', { isComposing: true });
      });
      expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();

      // Plain Escape collapses tray and focuses .v3-q-collapsed-btn
      act(() => {
        dispatchKeyDown(card!, 'Escape');
      });
      const collapsedBtn = container.querySelector<HTMLButtonElement>('.v3-q-collapsed-btn');
      expect(collapsedBtn).not.toBeNull();
      expect(document.activeElement).toBe(collapsedBtn);
      expect(collapsedBtn!.getAttribute('aria-expanded')).toBe('false');
      expect(collapsedBtn!.getAttribute('aria-controls')).toBe(trayPanelId);

      // Verify collapsed pill structure & accessibility
      const metaEl = container.querySelector<HTMLElement>('.v3-q-collapsed-meta');
      const previewEl = container.querySelector<HTMLElement>('.v3-q-collapsed-preview');
      const fullAction = container.querySelector<HTMLElement>('.v3-q-collapsed-action-full');
      const shortAction = container.querySelector<HTMLElement>('.v3-q-collapsed-action-short');
      expect(metaEl?.textContent).toContain('待你回答 · 2 题');
      expect(previewEl?.textContent).toBe('确认 灰度方案 v2 的切换窗口？');
      expect(fullAction?.textContent).toBe('展开作答');
      expect(shortAction?.textContent).toBe('展开');
      expect(fullAction?.getAttribute('aria-hidden')).not.toBe('true');
      expect(shortAction?.getAttribute('aria-hidden')).not.toBe('true');

      // Expanding focuses .v3-question-card cleanly
      act(() => {
        collapsedBtn!.click();
      });
      const reExpandedTray = container.querySelector<HTMLElement>('.v3-docked-question-tray');
      const reExpandedCard = container.querySelector<HTMLElement>('.v3-question-card');
      expect(reExpandedTray?.id).toBe(trayPanelId);
      expect(document.activeElement).toBe(reExpandedCard);

      // Clicking 收起 also restores focus deterministically to .v3-q-collapsed-btn
      const collapseBtnAgain = container.querySelector<HTMLButtonElement>('.v3-q-collapse-btn');
      expect(collapseBtnAgain?.getAttribute('aria-controls')).toBe(trayPanelId);
      act(() => {
        collapseBtnAgain!.click();
      });
      const collapsedBtnAgain = container.querySelector<HTMLButtonElement>('.v3-q-collapsed-btn');
      expect(document.activeElement).toBe(collapsedBtnAgain);

      act(() => root.unmount());
    });

    it('exposes stepped role="tablist"/tabpanel ARIA linkage and handles IME-guarded Arrow/Home/End focus without double-firing', () => {
      const questions = [
        { id: 's1', header: '步骤一', question: '第一题内容', options: [{ label: 'A1' }] },
        { id: 's2', header: '步骤二', question: '第二题内容', options: [{ label: 'B1' }] },
        { id: 's3', header: '步骤三', question: '第三题内容', options: [{ label: 'C1' }] },
      ];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <QuestionCard
            questions={questions}
            interactive={true}
            stepped={true}
            onSubmitStructured={vi.fn(async () => {})}
          />,
        );
      });

      const tablist = container.querySelector<HTMLElement>('[role="tablist"]');
      expect(tablist).not.toBeNull();

      const getTabs = () => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      const getPanel = () => container.querySelector<HTMLElement>('.v3-question-item[role="tabpanel"]');

      let tabs = getTabs();
      expect(tabs.length).toBe(3);
      expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
      expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
      for (const tab of tabs) {
        expect(tab.id.length).toBeGreaterThan(0);
        expect(tab.getAttribute('aria-controls')?.length).toBeGreaterThan(0);
      }

      let panel = getPanel();
      expect(panel).not.toBeNull();
      expect(panel!.id).toBe(tabs[0]!.getAttribute('aria-controls'));
      expect(panel!.getAttribute('aria-labelledby')).toBe(tabs[0]!.id);
      expect(panel!.textContent).toContain('第一题内容');

      // IME 229 & isComposing on tab must NOT switch steps or move focus
      act(() => {
        tabs[0]!.focus();
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { keyCode: 229 });
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { isComposing: true });
      });
      expect(document.activeElement).toBe(getTabs()[0]);
      expect(getPanel()!.textContent).toContain('第一题内容');

      // ArrowRight switches 0 -> 1 (not 2, proving no double-fire with card keydown) and moves focus synchronously
      act(() => {
        dispatchKeyDown(getTabs()[0]!, 'ArrowRight');
      });
      tabs = getTabs();
      panel = getPanel();
      expect(document.activeElement).toBe(tabs[1]);
      expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
      expect(panel!.id).toBe(tabs[1]!.getAttribute('aria-controls'));
      expect(panel!.getAttribute('aria-labelledby')).toBe(tabs[1]!.id);
      expect(panel!.textContent).toContain('第二题内容');

      // End jumps directly to last tab (index 2) and moves focus synchronously
      act(() => {
        dispatchKeyDown(tabs[1]!, 'End');
      });
      tabs = getTabs();
      expect(document.activeElement).toBe(tabs[2]);
      expect(tabs.map((t) => t.tabIndex)).toEqual([-1, -1, 0]);
      expect(getPanel()!.textContent).toContain('第三题内容');

      // ArrowRight wraps from last tab (2) -> first tab (0)
      act(() => {
        dispatchKeyDown(tabs[2]!, 'ArrowRight');
      });
      tabs = getTabs();
      expect(document.activeElement).toBe(tabs[0]);
      expect(getPanel()!.textContent).toContain('第一题内容');

      // ArrowLeft wraps from first tab (0) -> last tab (2)
      act(() => {
        dispatchKeyDown(tabs[0]!, 'ArrowLeft');
      });
      tabs = getTabs();
      expect(document.activeElement).toBe(tabs[2]);
      expect(getPanel()!.textContent).toContain('第三题内容');

      // Home jumps back to first tab (0) and moves focus synchronously
      act(() => {
        dispatchKeyDown(tabs[2]!, 'Home');
      });
      tabs = getTabs();
      expect(document.activeElement).toBe(tabs[0]);
      expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1, -1]);
      expect(getPanel()!.getAttribute('aria-labelledby')).toBe(tabs[0]!.id);

      act(() => root.unmount());
    });

    it('disarms skipConfirm when questionSetSignature changes and renders OS-aware desktop shortcut hints', () => {
      const onSkip = vi.fn(async () => {});
      const answeredDraft: QuestionDraftState = {
        selectedByIdx: { 0: ['方案 A'] },
        customByIdx: {},
        activeQ: 0,
        revealedByIdx: {},
      };

      const setA = [
        { id: 'qa_1', header: '集合 A', question: '旧问题 A？', options: [{ label: '方案 A' }] },
      ];
      const setB = [
        { id: 'qb_1', header: '集合 B', question: '新问题 B？', options: [{ label: '方案 A' }] },
      ];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      // Verify Windows/Linux OS hint renders Ctrl+Enter instead of ⌘⏎
      let restoreOs = mockNavigatorPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      try {
        act(() => {
          root.render(
            <QuestionCard
              questions={setA}
              interactive={true}
              draft={answeredDraft}
              onChangeDraft={() => {}}
              onSubmitStructured={vi.fn(async () => {})}
              onSkip={onSkip}
            />,
          );
        });

        const winHint = container.querySelector<HTMLElement>('.v3-kbd-only')?.textContent ?? '';
        expect(winHint).toContain('Ctrl+Enter 提交');
        expect(winHint).not.toContain('⌘⏎');

        // Arm skipConfirm on setA (answeredCount === 1)
        const findSkipBtn = () =>
          Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
            (b) => b.textContent?.includes('跳过'),
          );
        act(() => {
          findSkipBtn()!.click();
        });
        expect(findSkipBtn()!.textContent).toContain('确认放弃已答 1 题并跳过');
        expect(onSkip).not.toHaveBeenCalled();

        // Switch questionSetSignature to setB with the same controlled draft -> skipConfirm MUST disarm
        act(() => {
          root.render(
            <QuestionCard
              questions={setB}
              interactive={true}
              draft={answeredDraft}
              onChangeDraft={() => {}}
              onSubmitStructured={vi.fn(async () => {})}
              onSkip={onSkip}
            />,
          );
        });
        expect(findSkipBtn()!.textContent?.trim()).toBe('跳过提问');

        // First click on setB re-arms instead of immediately invoking onSkip
        act(() => {
          findSkipBtn()!.click();
        });
        expect(onSkip).not.toHaveBeenCalled();
        expect(findSkipBtn()!.textContent).toContain('确认放弃已答 1 题并跳过');
      } finally {
        restoreOs();
      }

      // Verify Linux also formats Ctrl+Enter, while macOS keeps ⌘⏎
      restoreOs = mockNavigatorPlatform('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)');
      try {
        act(() => {
          root.render(
            <QuestionCard
              questions={[
                ...setB,
                { id: 'qb_2', header: '步骤二', question: '第二题', options: [{ label: '继续' }] },
              ]}
              interactive={true}
              stepped={true}
              onSubmitStructured={vi.fn(async () => {})}
            />,
          );
        });
        expect(container.querySelector('.v3-kbd-only')?.textContent).toContain('Ctrl+Enter 提交');
      } finally {
        restoreOs();
      }

      restoreOs = mockNavigatorPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
      try {
        act(() => {
          root.render(
            <QuestionCard
              questions={setB}
              interactive={true}
              onSubmitStructured={vi.fn(async () => {})}
            />,
          );
        });
        expect(container.querySelector('.v3-kbd-only')?.textContent).toContain('⌘⏎ 提交');
      } finally {
        restoreOs();
      }

      act(() => root.unmount());
    });
  });

  describe('ApprovalSheet & ApprovalCard body lock, stepper swipe, code bar & inline Escape', () => {
    it.each(['sheet', 'inline'])('keeps in-flight decisions retryable and replaces terminal actions with readback in %s', async (surface) => {
      const container = document.body.appendChild(document.createElement('div'));
      const root = createRoot(container);
      const approval = makeApproval();
      const decide = vi.fn()
        .mockRejectedValueOnce(new ApiError(409, 'HTTP 409', { code: 'approval_in_flight' }))
        .mockRejectedValueOnce(new ApiError(409, 'HTTP 409', { code: 'approval_not_pending' }));
      const refresh = vi.fn()
        .mockRejectedValueOnce(new Error('同步暂不可用'))
        .mockResolvedValueOnce(undefined);
      const close = vi.fn();
      await act(async () => root.render(surface === 'sheet'
        ? <ApprovalSheet approval={approval} onDecide={decide} onClose={close} onRefreshApproval={refresh} />
        : <ApprovalCard approval={approval} onDecide={decide} onRefreshApproval={refresh} />));
      const find = (text: string) => Array.from(container.querySelectorAll('button'))
        .find((button) => button.textContent?.includes(text));
      await act(async () => { find('允许本次')!.click(); });
      expect(container.textContent).toContain('另一端正在提交');
      expect(find('允许本次')?.disabled).toBe(false);
      expect(find('刷新状态')).toBeTruthy();
      await act(async () => { find('允许本次')!.click(); });
      expect(find('允许本次')).toBeUndefined();
      expect(container.textContent).toContain('已在远端处理');
      await act(async () => { find('刷新状态')!.click(); });
      expect(container.textContent).toContain('同步暂不可用');
      await act(async () => { find('重试刷新状态')!.click(); });
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(close).not.toHaveBeenCalled();
      act(() => root.unmount());
    });

    it('acquires body.v3-model-sheet-open on open, releases on close/unmount, and allows horizontal touch swipe on .v3-q-stepper', () => {
      const questionApproval = makeApproval({
        id: 'apr_q_sheet',
        category: 'user_question',
        title: '回答 Agent 提问',
        commandText: null,
        rawInputJson: {
          questions: [
            { id: 'q1', header: '架构选择', question: '选择模块方案', options: [{ label: '方案 1' }] },
            { id: 'q2', header: '兼容性', question: '是否保留旧 API', options: [{ label: '保留' }] },
            { id: 'q3', header: '验证策略', question: '选择验证范围', options: [{ label: '核心回归' }] },
          ],
        },
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

      act(() => {
        root.render(
          <ApprovalSheet
            approval={questionApproval}
            onClose={vi.fn()}
            onDecide={vi.fn(async () => {})}
          />,
        );
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);

      // Horizontal touch swipe inside scrollable .v3-q-stepper must NOT be preventDefault()'d
      const stepper = container.querySelector<HTMLElement>('.v3-q-stepper');
      const firstPill = container.querySelector<HTMLElement>('.v3-q-step-pill');
      const sheetHead = container.querySelector<HTMLElement>('.v3-approval-sheet-head');
      expect(stepper).not.toBeNull();
      expect(firstPill).not.toBeNull();
      expect(sheetHead).not.toBeNull();

      Object.defineProperty(stepper!, 'scrollWidth', { configurable: true, value: 520 });
      Object.defineProperty(stepper!, 'clientWidth', { configurable: true, value: 240 });
      Object.defineProperty(stepper!, 'scrollLeft', { configurable: true, value: 40 });

      dispatchTouch(firstPill!, 'touchstart', 200, 120);
      const stepperMove = dispatchTouch(firstPill!, 'touchmove', 150, 123);
      expect(stepperMove.defaultPrevented).toBe(false);

      // Contrast: non-scrollable chrome drag IS guarded (preventDefault() === true)
      dispatchTouch(sheetHead!, 'touchstart', 150, 40);
      const chromeMove = dispatchTouch(sheetHead!, 'touchmove', 150, 80);
      expect(chromeMove.defaultPrevented).toBe(true);

      // Closing by passing approval={null} releases body lock
      act(() => {
        root.render(
          <ApprovalSheet approval={null} onClose={vi.fn()} onDecide={vi.fn(async () => {})} />,
        );
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

      // Re-opening acquires again, and unmounting releases cleanly
      act(() => {
        root.render(
          <ApprovalSheet
            approval={questionApproval}
            onClose={vi.fn()}
            onDecide={vi.fn(async () => {})}
          />,
        );
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);

      act(() => root.unmount());
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
    });

    it('blocks popstate dismissal while ApprovalSheet cardBusy is true, re-arms sentinel, and dismisses once settled', async () => {
      restoreViewport?.();
      restoreViewport = mockViewport(390, 'coarse');
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const onClose = vi.fn();
      const pendingDecision = createDeferred<void>();
      const onDecide = vi.fn(() => pendingDecision.promise);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <ApprovalSheet approval={makeApproval()} onClose={onClose} onDecide={onDecide} />,
        );
      });

      const initialPushCount = pushSpy.mock.calls.length;
      expect(initialPushCount).toBe(1);

      // Click 允许本次 -> cardBusy becomes true
      const allowBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('允许本次'),
      );
      expect(allowBtn).toBeTruthy();
      act(() => {
        allowBtn!.click();
      });
      expect(container.querySelector<HTMLButtonElement>('.v3-modal-close-btn')?.disabled).toBe(true);

      // popstate while busy MUST NOT close and MUST re-arm sentinel
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(pushSpy.mock.calls.length).toBe(initialPushCount + 1);

      // Settle by rejecting decision -> error shown, cardBusy false, close button re-enabled
      await act(async () => {
        pendingDecision.reject(new Error('网络中断'));
        await Promise.resolve();
      });
      expect(container.textContent).toContain('网络中断');
      expect(container.querySelector<HTMLButtonElement>('.v3-modal-close-btn')?.disabled).toBe(false);

      // Subsequent popstate now cleanly closes ApprovalSheet
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      act(() => root.unmount());
    });

    it('renders ApprovalCard command/path in non-overlapping .v3-approval-code-bar and toggles .is-ok / .is-fail copy classes', async () => {
      const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      const origExec = (document as { execCommand?: (cmd: string) => boolean }).execCommand;
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        // 1. Command approval
        act(() => {
          root.render(
            <ApprovalCard
              approval={makeApproval({ commandText: 'git push origin feature/r4', filePath: null })}
              onDecide={vi.fn(async () => {})}
            />,
          );
        });

        const wrap = container.querySelector<HTMLElement>('.v3-approval-code-wrap');
        const bar = wrap?.querySelector<HTMLElement>('.v3-approval-code-bar');
        const kind = bar?.querySelector<HTMLElement>('.v3-approval-code-kind');
        const copyBtn = bar?.querySelector<HTMLButtonElement>('.v3-approval-copy-btn');
        const pre = wrap?.querySelector<HTMLElement>('pre.v3-approval-code');

        expect(wrap).not.toBeNull();
        expect(bar).not.toBeNull();
        expect(kind?.textContent).toBe('执行命令');
        expect(copyBtn).not.toBeNull();
        expect(pre).not.toBeNull();
        expect(pre?.textContent).toBe('git push origin feature/r4');
        // Code bar is cleanly separated from <pre>
        expect(bar!.contains(pre!)).toBe(false);
        expect(pre!.contains(bar!)).toBe(false);

        // Copy success -> .is-ok
        (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => true);
        await act(async () => {
          copyBtn!.click();
          await Promise.resolve();
        });
        expect(copyBtn!.classList.contains('is-ok')).toBe(true);
        expect(copyBtn!.classList.contains('is-fail')).toBe(false);
        expect(copyBtn!.textContent).toContain('已复制');

        // Copy failure -> .is-fail
        (document as { execCommand?: (cmd: string) => boolean }).execCommand = vi.fn(() => false);
        await act(async () => {
          copyBtn!.click();
          await Promise.resolve();
        });
        expect(copyBtn!.classList.contains('is-fail')).toBe(true);
        expect(copyBtn!.classList.contains('is-ok')).toBe(false);
        expect(copyBtn!.textContent).toContain('复制失败');

        // 2. File-path-only approval -> 目标路径
        act(() => {
          root.render(
            <ApprovalCard
              approval={makeApproval({
                id: 'apr_path_only',
                commandText: null,
                filePath: '/repo/apps/web/src/styles/theme.css',
              })}
              onDecide={vi.fn(async () => {})}
            />,
          );
        });
        expect(container.querySelector('.v3-approval-code-kind')?.textContent).toBe('目标路径');
        expect(container.querySelector('pre.v3-approval-code')?.textContent).toBe(
          '/repo/apps/web/src/styles/theme.css',
        );
      } finally {
        act(() => root.unmount());
        if (origClipboard) {
          Object.defineProperty(navigator, 'clipboard', origClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
        if (origExec) {
          (document as { execCommand?: (cmd: string) => boolean }).execCommand = origExec;
        } else {
          delete (document as { execCommand?: unknown }).execCommand;
        }
      }
    });

    it('handles Escape inside inline ApprovalCard note row with IME 229 & busy guards, stops propagation, and restores focus to note toggle', async () => {
      const parentKeyDown = vi.fn();
      const pendingDeny = createDeferred<void>();
      const onDecide = vi.fn(() => pendingDeny.promise);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);

      act(() => {
        root.render(
          <div onKeyDown={parentKeyDown}>
            <ApprovalCard
              approval={makeApproval({ id: 'apr_inline_esc' })}
              enableKeyboardShortcuts={false}
              onDecide={onDecide}
            />
          </div>,
        );
      });

      const noteToggle = container.querySelector<HTMLButtonElement>('[data-approval-note-toggle]');
      expect(noteToggle).not.toBeNull();

      // Open note row -> input receives focus
      act(() => {
        noteToggle!.click();
      });
      const noteRow = container.querySelector<HTMLElement>('.v3-approval-note-row');
      const noteInput = noteRow?.querySelector<HTMLInputElement>('input.cc-input');
      expect(noteRow).not.toBeNull();
      expect(noteInput).not.toBeNull();
      expect(document.activeElement).toBe(noteInput);

      // IME 229 and isComposing Escape must NOT close note row
      act(() => {
        dispatchKeyDown(noteInput!, 'Escape', { keyCode: 229 });
        dispatchKeyDown(noteInput!, 'Escape', { isComposing: true });
      });
      expect(container.querySelector('.v3-approval-note-row')).not.toBeNull();

      // Enter note and trigger busy deny_with_note -> Escape while busy must NOT close note row
      act(() => {
        setInputValue(noteInput!, '请改用只读诊断命令');
      });
      const sendDenyBtn = Array.from(noteRow!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('发送拒绝'),
      );
      expect(sendDenyBtn?.disabled).toBe(false);
      act(() => {
        sendDenyBtn!.click();
      });

      act(() => {
        dispatchKeyDown(noteInput!, 'Escape');
      });
      expect(container.querySelector('.v3-approval-note-row')).not.toBeNull();

      // Reject decision so card returns to !busy with note row still mounted
      await act(async () => {
        pendingDeny.reject(new Error('暂时无法提交'));
        await Promise.resolve();
      });
      expect(container.querySelector('.v3-approval-note-row')).not.toBeNull();

      // Plain Escape closes note row, isolates Escape from ancestor, and restores focus to [data-approval-note-toggle]
      parentKeyDown.mockClear();
      act(() => {
        const inputAgain = container.querySelector<HTMLInputElement>('.v3-approval-note-row input.cc-input')!;
        inputAgain.focus();
        dispatchKeyDown(inputAgain, 'Escape');
      });

      expect(container.querySelector('.v3-approval-note-row')).toBeNull();
      expect(parentKeyDown).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(
        container.querySelector<HTMLButtonElement>('[data-approval-note-toggle]'),
      );

      act(() => root.unmount());
    });
  });

  describe('6-Theme & Mobile CSS invariants (theme.css)', () => {
    const css = fs
      .readFileSync(path.resolve(__dirname, '../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('uses token-backed .cc-badge-purple with zero raw purple hex literals and defines monochrome override', () => {
      const baseMatch = css.match(/^\.cc-badge-purple\s*\{([^}]+)\}/m);
      expect(baseMatch).not.toBeNull();
      expect(baseMatch![1]).toContain('var(--purple)');
      expect(baseMatch![1]).not.toMatch(/#a855f7|#c084fc|#7c3aed/i);
      expect(css).not.toMatch(/#a855f7|#c084fc|#7c3aed/i);

      const monoMatch = css.match(
        /\[data-theme-preset='monochrome'\]\s+\.cc-badge-purple\s*\{([^}]+)\}/,
      );
      expect(monoMatch).not.toBeNull();
      expect(monoMatch![1]).toContain('var(--purple)');
    });

    it('applies inset outline-offset: -2px to flush and scroll-bounded :focus-visible targets', () => {
      const focusRule = css.match(
        /\.v3-question-card:focus-visible,\s*\.v3-q-step-pill:focus-visible,\s*\.v3-q-collapsed-btn:focus-visible,\s*\.v3-approval-receipt-head:focus-visible\s*\{([^}]+)\}/,
      );
      expect(focusRule).not.toBeNull();
      expect(focusRule![1]).toMatch(/outline-offset:\s*-2px;/);
    });

    it('enforces @media (max-width: 640px) collapsed pill tap-target/layout rules and html[data-kb-open="1"] tray clamping', () => {
      const mediaStart = css.indexOf('@media (max-width: 640px) {\n  .v3-q-collapsed-btn');
      expect(mediaStart).toBeGreaterThan(-1);
      const kbIdx = css.indexOf("html[data-kb-open='1'] .v3-docked-question-tray", mediaStart);
      expect(kbIdx).toBeGreaterThan(mediaStart);

      const mediaBlock = css.slice(mediaStart, kbIdx);
      expect(mediaBlock).toMatch(/\.v3-q-collapsed-btn\s*\{[^}]*min-height:\s*44px;/s);
      expect(mediaBlock).toMatch(/\.v3-q-collapsed-preview\s*\{[^}]*flex:\s*none;/s);
      expect(mediaBlock).toMatch(/\.v3-q-collapsed-action-full\s*\{[^}]*display:\s*none;/s);
      expect(mediaBlock).toMatch(/\.v3-q-collapsed-action-short\s*\{[^}]*display:\s*inline;/s);

      expect(css).toMatch(
        /html\[data-kb-open='1'\]\s+\.v3-docked-question-tray\s+\.v3-q-banner-notice\s*\{[^}]*display:\s*none;/s,
      );
      expect(css).toMatch(
        /html\[data-kb-open='1'\]\s+\.v3-docked-question-tray\s+\.v3-question-list\s*\{[^}]*max-height:\s*max\(84px,\s*calc\(var\(--vvh,\s*100dvh\)\s*-\s*196px\)\);/s,
      );
    });

    it('qualifies .cc-mini-btn.v3-approval-copy-btn.is-ok/.is-fail at (0,3,0) and wraps .v3-approval-title-group', () => {
      expect(css).toMatch(
        /\.cc-mini-btn\.v3-approval-copy-btn\.is-ok\s*\{[^}]*color:\s*var\(--green\);/s,
      );
      expect(css).toMatch(
        /\.cc-mini-btn\.v3-approval-copy-btn\.is-fail\s*\{[^}]*color:\s*var\(--red\);/s,
      );
      expect(css).toMatch(/\.v3-approval-title-group\s*\{[^}]*flex-wrap:\s*wrap;/s);
    });
  });
});
