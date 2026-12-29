// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConfirmArm } from '../../../components/ui/ConfirmArm';
import {
  ApiError,
  projectsApi,
  usageApi,
  type GitBranchListItem,
  type SwitchPreflightResponse,
  type TaskUsageSummaryResponse,
} from '../../../lib/api';
import type { ModelTpsSnapshot } from '../../../lib/modelTps';
import { useModalFocus } from '../../../lib/useModalFocus';
import { StagedSwitchBanner, SwitchPreflightModal } from '../SwitchPreflightUI';
import { BaseBranchPicker } from './BaseBranchPicker';
import {
  ContextUsageRing,
  formatTokensShort,
  type ContextUsageSummary,
} from './ContextUsageRing';
import { ModelTpsBadge } from './ModelTpsBadge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  };
}

function mockViewport(width: number, coarse: boolean, height = coarse ? 667 : 800) {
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
    const matchesMax = (() => {
      const m = q.match(/max-width:\s*(\d+)px/);
      return m ? width <= Number(m[1]) : false;
    })();
    const matchesPointer = coarse
      ? q.includes('coarse') || q.includes('hover: none')
      : q.includes('hover: hover') && q.includes('pointer: fine');
    return {
      matches: matchesMax || matchesPointer,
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

function dispatchKey(
  target: EventTarget,
  key: string,
  opts: {
    composing?: boolean;
    keyCode?: number;
    shiftKey?: boolean;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: Boolean(opts.shiftKey),
    ...(opts.composing !== undefined ? { isComposing: opts.composing } : {}),
  });
  if (opts.keyCode !== undefined) {
    Object.defineProperty(ev, 'keyCode', { value: opts.keyCode });
  }
  target.dispatchEvent(ev);
  return ev;
}

function dispatchPointerDown(target: EventTarget): Event {
  const ev =
    typeof PointerEvent !== 'undefined'
      ? new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
      : new Event('pointerdown', { bubbles: true, cancelable: true });
  target.dispatchEvent(ev);
  return ev;
}

function setNativeInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeTaskUsageSummary(
  taskId: string,
  totalTokens: number,
  overrides: Partial<TaskUsageSummaryResponse> = {},
): TaskUsageSummaryResponse {
  return {
    taskId,
    totals: {
      uncachedInputTokens: Math.round(totalTokens * 0.4),
      cacheWriteTokens: Math.round(totalTokens * 0.1),
      cacheReadTokens: Math.round(totalTokens * 0.35),
      inputTokens: Math.round(totalTokens * 0.85),
      outputTokens: Math.round(totalTokens * 0.15),
      reasoningTokens: 0,
      totalTokens,
      cacheHitRate: 41.2,
      actualCostUsd: 0.1234,
      subscriptionEquivalentUsd: 0.25,
      equivalentCostUsd: 0.25,
      turns: 3,
      exactTurns: 3,
      estimatedTurns: 0,
    },
    byHarness: [
      {
        harness: 'codex',
        channelId: 'ch_openrouter',
        channelName: 'OpenRouter Very Long Channel Name For Truncation',
        billingKind: 'byok_api',
        turns: 3,
        sharePercent: 100,
        uncachedInputTokens: Math.round(totalTokens * 0.4),
        cacheWriteTokens: Math.round(totalTokens * 0.1),
        cacheReadTokens: Math.round(totalTokens * 0.35),
        inputTokens: Math.round(totalTokens * 0.85),
        outputTokens: Math.round(totalTokens * 0.15),
        reasoningTokens: 0,
        totalTokens,
        cacheHitRate: 41.2,
        actualCostUsd: 0.1234,
        subscriptionEquivalentUsd: 0.25,
        equivalentCostUsd: 0.25,
      },
    ],
    turns: [],
    ...overrides,
  };
}

function makeTpsSnapshot(overrides: Partial<ModelTpsSnapshot> = {}): ModelTpsSnapshot {
  return {
    taskId: 'tsk_1',
    modelKey: 'codex::native::gpt-6.2-sol',
    harness: 'codex',
    model: 'gpt-6.2-sol',
    channelId: null,
    phase: 'streaming',
    currentTps: 52.4,
    peakTps: 68.0,
    averageTps: 49.1,
    effectiveTps: 44.8,
    outputTokens: 320,
    exactTokens: true,
    activeDecodeMs: 6500,
    ttftMs: 720,
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function makePreflight(
  overrides: Partial<SwitchPreflightResponse> = {},
): SwitchPreflightResponse {
  return {
    status: 'needs_confirmation',
    sourceHarness: 'codex',
    targetHarness: 'antigravity',
    hostSupportsBridge: true,
    detectedDependencies: { usedMcpServers: ['db'], usedSkills: ['tdd'] },
    autoBridgeMcps: ['db'],
    autoBridgeSkills: ['tdd'],
    ruleFilesToAnchor: ['AGENTS.md'],
    warnings: [
      {
        kind: 'non_portable_plugin',
        name: 'codex-hook',
        message: '插件 codex-hook 无法自动迁移',
      },
    ],
    recommendedAlternatives: [
      {
        harness: 'claude',
        model: 'opus',
        effort: 'high',
        remainingPercent: 80,
        warningCount: 0,
        autoBridgeCount: 1,
        compatible: true,
      },
    ],
    ...overrides,
  };
}

function ConfirmArmProbe() {
  const arm = useConfirmArm(5000);
  return (
    <button type="button" data-testid="confirm-arm-probe" onClick={() => arm.trigger(() => {})}>
      {arm.armed ? 'ARMED' : 'IDLE'}
    </button>
  );
}

function HostModalHarness({
  open,
  zIndex = 100,
  onClose,
  children,
}: {
  open: boolean;
  zIndex?: number;
  onClose: () => void;
  children: ReactNode;
}) {
  const cardRef = useRef<HTMLDivElement | null>(null);
  useModalFocus({
    open,
    containerRef: cardRef,
    onClose,
  });
  if (!open) return null;
  return (
    <div
      className="v3-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Host Modal"
      style={{ zIndex }}
    >
      <div ref={cardRef} className="v3-modal-card" tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}

function extractBalancedMediaBodies(css: string, mediaHeaderRe: RegExp): string[] {
  const bodies: string[] = [];
  const flags = mediaHeaderRe.flags.includes('g') ? mediaHeaderRe.flags : `${mediaHeaderRe.flags}g`;
  const re = new RegExp(mediaHeaderRe.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const openBraceIdx = css.indexOf('{', match.index + match[0].length - 1);
    if (openBraceIdx < 0) continue;
    let depth = 0;
    let endIdx = -1;
    for (let i = openBraceIdx; i < css.length; i += 1) {
      const ch = css[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx > openBraceIdx) {
      bodies.push(css.slice(openBraceIdx + 1, endIdx));
    }
  }
  return bodies;
}

function stripBalancedMediaBlocks(css: string, mediaHeaderRe: RegExp): string {
  const flags = mediaHeaderRe.flags.includes('g') ? mediaHeaderRe.flags : `${mediaHeaderRe.flags}g`;
  const re = new RegExp(mediaHeaderRe.source, flags);
  const ranges: Array<[number, number]> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(css)) !== null) {
    const openBraceIdx = css.indexOf('{', match.index + match[0].length - 1);
    if (openBraceIdx < 0) continue;
    let depth = 0;
    let endIdx = -1;
    for (let i = openBraceIdx; i < css.length; i += 1) {
      const ch = css[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx > openBraceIdx) {
      ranges.push([match.index, endIdx + 1]);
    }
  }
  let out = css;
  for (let i = ranges.length - 1; i >= 0; i -= 1) {
    const [start, end] = ranges[i]!;
    out = out.slice(0, start) + out.slice(end);
  }
  return out;
}

const mountedRoots: Root[] = [];
function mountRoot(container: HTMLElement): Root {
  const root = createRoot(container);
  mountedRoots.push(root);
  return root;
}

describe('Round 18 — Composer Popovers (ContextUsageRing, ModelTpsBadge, BaseBranchPicker) & SwitchPreflightUI Boundaries', () => {
  const origInnerWidth = window.innerWidth;
  const origInnerHeight = window.innerHeight;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    mockViewport(1440, false, 900);
    document.body.innerHTML = '';
    document.body.className = '';
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      try {
        act(() => root.unmount());
      } catch {
        // already unmounted
      }
    }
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
    document.body.innerHTML = '';
    document.body.className = '';
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('wraps Tab at the checked effort even when later radio buttons have negative tabIndex', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mountedRoots.push(root);
    act(() => {
      root.render(
        <HostModalHarness open onClose={vi.fn()}>
          <button type="button">关闭</button>
          <div role="radiogroup" aria-label="推理强度">
            <button type="button" role="radio" aria-checked="true" tabIndex={0}>High</button>
            <button type="button" role="radio" aria-checked="false" tabIndex={-1}>Ultra</button>
          </div>
        </HostModalHarness>,
      );
    });
    const first = container.querySelector('button')!;
    const current = container.querySelector<HTMLButtonElement>('[aria-checked="true"]')!;
    current.focus();
    current.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(first);
    first.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(current);
  });

  describe('1. ContextUsageRing.tsx Boundaries', () => {
    const BASE_USAGE: ContextUsageSummary = {
      usedTokens: 90_000,
      windowTokens: 200_000,
      percent: 45,
      isWarning: false,
      isOverLimit: false,
      isEstimatedWindow: false,
    };

    it('enforces topmost Escape isolation (yields to higher modal, ConfirmArm, and IME 229), wires aria-controls, and restores trigger focus', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderScene = (showHigherModal: boolean) => {
        act(() => {
          root.render(
            <div>
              <ContextUsageRing usage={BASE_USAGE} />
              <ConfirmArmProbe />
              {showHigherModal && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="Higher Modal"
                  style={{ zIndex: 150 }}
                >
                  <button type="button">Higher Action</button>
                </div>
              )}
            </div>,
          );
        });
      };

      renderScene(false);
      const trigger = container.querySelector<HTMLButtonElement>('.v3-ctx-ring-btn')!;
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(trigger.getAttribute('aria-controls')).toBeNull();

      act(() => {
        trigger.focus();
        trigger.click();
      });

      const popover = document.body.querySelector<HTMLElement>('.v3-ctx-ring-popover.is-fixed-portal')!;
      expect(popover).toBeTruthy();
      expect(popover.id).toBeTruthy();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(popover.id);

      // 1. Stacked higher modal -> Escape must yield and keep ContextUsageRing popover open
      renderScene(true);
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).not.toBeNull();

      // Remove higher modal
      renderScene(false);

      // 2. Armed ConfirmArm -> Escape must yield to ConfirmArm disarm and keep popover open
      const armBtn = container.querySelector<HTMLButtonElement>('[data-testid="confirm-arm-probe"]')!;
      act(() => {
        armBtn.click();
      });
      expect(armBtn.textContent).toBe('ARMED');
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(armBtn.textContent).toBe('IDLE');
      expect(document.body.querySelector('.v3-ctx-ring-popover')).not.toBeNull();

      // 3. IME composition Escape (isComposing / keyCode 229) must be ignored
      act(() => {
        dispatchKey(window, 'Escape', { composing: true });
        dispatchKey(window, 'Escape', { keyCode: 229 });
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).not.toBeNull();

      // 4. Plain topmost Escape closes popover and restores focus to trigger
      let escEvent!: KeyboardEvent;
      act(() => {
        escEvent = dispatchKey(window, 'Escape');
      });
      expect(escEvent.defaultPrevented).toBe(true);
      expect(document.body.querySelector('.v3-ctx-ring-popover')).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute('aria-controls')).toBeNull();
    });

    it('B1: swallows trailing click ONLY on direct .v3-modal-backdrop scrim and NEVER swallows buttons inside .v3-modal-card', () => {
      const backdropClick = vi.fn();
      const cardBtnClick = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <div
            className="v3-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) backdropClick();
            }}
          >
            <div className="v3-modal-card">
              <ContextUsageRing usage={BASE_USAGE} />
              <button type="button" data-testid="card-sibling-btn" onClick={cardBtnClick}>
                Card Action
              </button>
            </div>
          </div>,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('.v3-ctx-ring-btn')!;
      const backdrop = container.querySelector<HTMLDivElement>('.v3-modal-backdrop')!;
      const cardBtn = container.querySelector<HTMLButtonElement>('[data-testid="card-sibling-btn"]')!;

      // Case A: Pointerdown + click on button INSIDE .v3-modal-card closes popover WITHOUT swallowing click
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).not.toBeNull();
      act(() => {
        dispatchPointerDown(cardBtn);
        cardBtn.click();
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).toBeNull();
      expect(cardBtnClick).toHaveBeenCalledTimes(1);

      // Case B: Pointerdown + click DIRECTLY on .v3-modal-backdrop swallows trailing scrim click once
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).not.toBeNull();
      act(() => {
        dispatchPointerDown(backdrop);
        backdrop.click();
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).toBeNull();
      expect(backdropClick).not.toHaveBeenCalled();

      // Subsequent direct scrim click works normally (swallow cleaned up)
      act(() => {
        backdrop.click();
      });
      expect(backdropClick).toHaveBeenCalledTimes(1);
    });

    it('honors 7-state taskUsage lifecycle: honest alert+retry on failure, stale cross-task discard via seq, and B2 auto-close on usage -> null', async () => {
      const deferredB = createDeferred<TaskUsageSummaryResponse>();
      const deferredC = createDeferred<TaskUsageSummaryResponse>();
      let taskACalls = 0;

      vi.spyOn(usageApi, 'taskSummary').mockImplementation((taskId: string) => {
        if (taskId === 'task_A') {
          taskACalls += 1;
          if (taskACalls === 1) {
            return Promise.reject(new ApiError(503, 'HTTP 503'));
          }
          return Promise.resolve(makeTaskUsageSummary('task_A', 12_500));
        }
        if (taskId === 'task_B') return deferredB.promise;
        return deferredC.promise;
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderRing = (usage: ContextUsageSummary | null, taskId?: string) => {
        act(() => {
          root.render(<ContextUsageRing usage={usage} taskId={taskId} />);
        });
      };

      renderRing(BASE_USAGE, 'task_A');
      act(() => {
        container.querySelector<HTMLButtonElement>('.v3-ctx-ring-btn')!.click();
      });
      await flushMicrotasks();

      // Rejection must show honest role="alert" error banner with Retry button, NOT "尚无累计账单记录"
      const alertBanner = document.body.querySelector<HTMLElement>('.v3-ctx-bill-error[role="alert"]')!;
      expect(alertBanner).toBeTruthy();
      expect(alertBanner.textContent).toContain('HTTP 503');
      expect(document.body.querySelector('.v3-ctx-ring-popover')?.textContent).not.toContain(
        '尚无累计账单记录',
      );

      const retryBtn = alertBanner.querySelector<HTMLButtonElement>('.v3-ctx-bill-retry-btn')!;
      expect(retryBtn.textContent?.trim()).toBe('重试');
      act(() => {
        retryBtn.click();
      });
      await flushMicrotasks();

      // Recovery cleanly clears alert and renders task_A totals
      expect(document.body.querySelector('.v3-ctx-bill-error')).toBeNull();
      expect(document.body.querySelector('.v3-ctx-bill-total')?.textContent).toContain('12.5k tok');

      // Cross-task stale response discard: switch task_A -> task_B (slow) -> task_C (fast)
      renderRing(BASE_USAGE, 'task_B');
      await flushMicrotasks(2);
      expect(document.body.querySelector('.v3-ctx-bill-loading')).not.toBeNull();

      renderRing(BASE_USAGE, 'task_C');
      await flushMicrotasks(2);

      await act(async () => {
        deferredC.resolve(makeTaskUsageSummary('task_C', 88_000));
        await Promise.resolve();
      });
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-ctx-bill-total')?.textContent).toContain('88.0k tok');

      // Late resolution from stale task_B must be discarded by taskUsageSeqRef
      await act(async () => {
        deferredB.resolve(makeTaskUsageSummary('task_B', 999_000));
        await Promise.resolve();
      });
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-ctx-bill-total')?.textContent).toContain('88.0k tok');
      expect(document.body.querySelector('.v3-ctx-ring-popover')?.textContent).not.toContain('999.0k');

      // B2: transitioning usage -> null while open auto-closes; returning usage does NOT spontaneously reopen
      renderRing(null, 'task_C');
      expect(document.body.querySelector('.v3-ctx-ring-popover')).toBeNull();
      expect(container.querySelector('.v3-ctx-ring-btn')).toBeNull();

      renderRing(BASE_USAGE, 'task_C');
      expect(container.querySelector('.v3-ctx-ring-btn')).not.toBeNull();
      expect(document.body.querySelector('.v3-ctx-ring-popover')).toBeNull();
    });

    it('sanitizes NaN/Infinity/-10/>100% inputs into clamped role="progressbar" A11y and finite non-negative strokeDashoffset', () => {
      expect(formatTokensShort(Number.NaN)).toBe('0');
      expect(formatTokensShort(Number.POSITIVE_INFINITY)).toBe('0');
      expect(formatTokensShort(Number.NEGATIVE_INFINITY)).toBe('0');
      expect(formatTokensShort(-10)).toBe('0');
      expect(formatTokensShort(0)).toBe('0');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const assertSanitized = (usage: ContextUsageSummary, expectedValueNow: string) => {
        act(() => {
          root.render(<ContextUsageRing usage={usage} />);
        });
        const trigger = container.querySelector<HTMLButtonElement>('.v3-ctx-ring-btn')!;
        if (trigger.getAttribute('aria-expanded') !== 'true') {
          act(() => {
            trigger.click();
          });
        }
        const popover = document.body.querySelector<HTMLElement>('.v3-ctx-ring-popover')!;
        expect(trigger.textContent).not.toMatch(/NaN|Infinity/);
        expect(popover.textContent).not.toMatch(/NaN|Infinity/);

        const circles = trigger.querySelectorAll('circle');
        const offsetRaw = Number(circles[1]?.getAttribute('stroke-dashoffset'));
        expect(Number.isFinite(offsetRaw)).toBe(true);
        expect(offsetRaw).toBeGreaterThanOrEqual(0);

        const bar = popover.querySelector<HTMLElement>('[role="progressbar"]')!;
        expect(bar).toBeTruthy();
        expect(bar.getAttribute('aria-valuemin')).toBe('0');
        expect(bar.getAttribute('aria-valuemax')).toBe('100');
        expect(bar.getAttribute('aria-valuenow')).toBe(expectedValueNow);
      };

      assertSanitized(
        {
          usedTokens: Number.POSITIVE_INFINITY,
          windowTokens: Number.NaN,
          percent: Number.NaN,
          isWarning: false,
        },
        '0',
      );
      assertSanitized(
        {
          usedTokens: -10,
          windowTokens: 200_000,
          percent: -10,
          isWarning: false,
        },
        '0',
      );
      assertSanitized(
        {
          usedTokens: 320_000,
          windowTokens: 200_000,
          percent: 160,
          isWarning: true,
          isOverLimit: true,
        },
        '100',
      );
    });

    it('keeps popover stable on internal scroll without drifting or closing, and uses semantic classes instead of blocking inline styles', async () => {
      vi.spyOn(usageApi, 'taskSummary').mockResolvedValue(
        makeTaskUsageSummary('task_over', 250_000),
      );

      let anchorTop = 420;
      const origRect = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.classList.contains('v3-ctx-ring-wrap')) {
          return makeDomRect(800, anchorTop, 48, 24);
        }
        if (this.classList.contains('v3-ctx-ring-popover')) {
          return makeDomRect(500, 120, 338, 280);
        }
        return origRect.call(this);
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <ContextUsageRing
            taskId="task_over"
            usage={{
              usedTokens: 260_000,
              windowTokens: 200_000,
              percent: 100,
              isWarning: true,
              isOverLimit: true,
            }}
          />,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('.v3-ctx-ring-btn')!;
      expect(trigger.classList.contains('is-over')).toBe(true);
      expect(trigger.querySelector('.v3-ctx-ring-pct.is-over')).not.toBeNull();

      act(() => {
        trigger.click();
      });
      await flushMicrotasks();

      const popover = document.body.querySelector<HTMLElement>('.v3-ctx-ring-popover')!;
      expect(popover).toBeTruthy();

      // Semantic classes replace blocking inline styles
      const closeBtn = popover.querySelector<HTMLButtonElement>('.v3-ctx-pop-close')!;
      const relayName = popover.querySelector<HTMLElement>('.v3-ctx-relay-name')!;
      const warnBox = popover.querySelector<HTMLElement>('.v3-ctx-ring-warn.is-over')!;
      expect(closeBtn).toBeTruthy();
      expect(closeBtn.getAttribute('style')).toBeNull();
      expect(relayName).toBeTruthy();
      expect(relayName.getAttribute('style')).toBeNull();
      expect(warnBox).toBeTruthy();
      expect(warnBox.getAttribute('style')).toBeNull();

      // Internal scroll inside popover must NOT close or drift coordinates even if anchor shifts
      const initialTop = popover.style.top;
      anchorTop = 580;
      act(() => {
        relayName.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(document.body.querySelector('.v3-ctx-ring-popover')).not.toBeNull();
      expect(popover.style.top).toBe(initialTop);

      // External scroll outside popover DOES reposition cleanly
      act(() => {
        document.body.dispatchEvent(new Event('scroll', { bubbles: false }));
      });
      expect(popover.style.top).not.toBe(initialTop);
    });
  });

  describe('2. ModelTpsBadge.tsx Boundaries', () => {
    it('enforces topmost Escape isolation (yields to higher modal, ConfirmArm, IME 229), wires aria-controls, and restores trigger focus', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderScene = (showHigherModal: boolean) => {
        act(() => {
          root.render(
            <div>
              <ModelTpsBadge tps={makeTpsSnapshot()} alwaysVisible showLabel />
              <ConfirmArmProbe />
              {showHigherModal && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="Higher Modal"
                  style={{ zIndex: 150 }}
                >
                  <button type="button">OK</button>
                </div>
              )}
            </div>,
          );
        });
      };

      renderScene(false);
      const trigger = container.querySelector<HTMLButtonElement>('.v3-tps-pill-btn')!;
      expect(trigger.getAttribute('aria-controls')).toBeNull();

      act(() => {
        trigger.focus();
        trigger.click();
      });

      const popover = document.body.querySelector<HTMLElement>('.v3-tps-popover.is-fixed-portal')!;
      expect(popover).toBeTruthy();
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(trigger.getAttribute('aria-controls')).toBe(popover.id);

      // Higher modal yields Escape
      renderScene(true);
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(document.body.querySelector('.v3-tps-popover')).not.toBeNull();

      renderScene(false);

      // Armed ConfirmArm yields Escape
      const armBtn = container.querySelector<HTMLButtonElement>('[data-testid="confirm-arm-probe"]')!;
      act(() => {
        armBtn.click();
      });
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(armBtn.textContent).toBe('IDLE');
      expect(document.body.querySelector('.v3-tps-popover')).not.toBeNull();

      // IME 229 / composing ignored
      act(() => {
        dispatchKey(window, 'Escape', { composing: true });
        dispatchKey(window, 'Escape', { keyCode: 229 });
      });
      expect(document.body.querySelector('.v3-tps-popover')).not.toBeNull();

      // Topmost Escape closes & restores focus to trigger
      let escEv!: KeyboardEvent;
      act(() => {
        escEv = dispatchKey(window, 'Escape');
      });
      expect(escEv.defaultPrevented).toBe(true);
      expect(document.body.querySelector('.v3-tps-popover')).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute('aria-controls')).toBeNull();
    });

    it('B1: swallows trailing click ONLY on direct .v3-modal-backdrop scrim and NEVER swallows buttons inside .v3-modal-card', () => {
      const backdropClick = vi.fn();
      const cardBtnClick = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <div
            className="v3-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) backdropClick();
            }}
          >
            <div className="v3-modal-card">
              <ModelTpsBadge tps={makeTpsSnapshot()} alwaysVisible showLabel />
              <button type="button" data-testid="tps-card-btn" onClick={cardBtnClick}>
                Inside Card
              </button>
            </div>
          </div>,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('.v3-tps-pill-btn')!;
      const backdrop = container.querySelector<HTMLDivElement>('.v3-modal-backdrop')!;
      const cardBtn = container.querySelector<HTMLButtonElement>('[data-testid="tps-card-btn"]')!;

      // Button inside modal card is NEVER swallowed
      act(() => {
        trigger.click();
      });
      act(() => {
        dispatchPointerDown(cardBtn);
        cardBtn.click();
      });
      expect(document.body.querySelector('.v3-tps-popover')).toBeNull();
      expect(cardBtnClick).toHaveBeenCalledTimes(1);

      // Direct backdrop scrim click is swallowed once
      act(() => {
        trigger.click();
      });
      act(() => {
        dispatchPointerDown(backdrop);
        backdrop.click();
      });
      expect(document.body.querySelector('.v3-tps-popover')).toBeNull();
      expect(backdropClick).not.toHaveBeenCalled();

      // Next direct scrim click succeeds
      act(() => {
        backdrop.click();
      });
      expect(backdropClick).toHaveBeenCalledTimes(1);
    });

    it('sanitizes NaN/Infinity/negative telemetry metrics (never renders NaN/Infinity/negative seconds) and preserves title XOR data-tip', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // 1. Valid headline currentTps with poisoned secondary telemetry fields
      act(() => {
        root.render(
          <ModelTpsBadge
            alwaysVisible
            showLabel
            tps={makeTpsSnapshot({
              phase: 'streaming',
              currentTps: 42.3,
              averageTps: Number.NaN,
              effectiveTps: Number.POSITIVE_INFINITY,
              peakTps: -25,
              outputTokens: Number.NaN,
              ttftMs: -420,
              activeDecodeMs: Number.POSITIVE_INFINITY,
            })}
          />,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('.v3-tps-pill-btn')!;
      expect(trigger.getAttribute('title')).toBeTruthy();
      expect(trigger.getAttribute('data-tip')).toBeNull();
      expect(trigger.textContent).toContain('42.3 tok/s');

      act(() => {
        trigger.click();
      });
      const pop = document.body.querySelector<HTMLElement>('.v3-tps-popover')!;
      expect(pop.textContent).toContain('42.3 tok/s');
      expect(pop.textContent).not.toMatch(/NaN|Infinity|-\d+\.\d+s/);
      expect(pop.textContent).not.toContain('峰值速率');
      expect(pop.textContent).not.toContain('首字延迟');
      expect(pop.textContent).not.toContain('纯解码耗时');
      const modelLine = pop.querySelector<HTMLElement>('.v3-tps-model-line')!;
      expect(modelLine.getAttribute('title')).toBeTruthy();
      expect(modelLine.getAttribute('data-tip')).toBeNull();

      // 2. Poisoned headline currentTps (NaN / -5 / Infinity) degrades cleanly without NaN/Infinity
      act(() => {
        root.render(
          <ModelTpsBadge
            alwaysVisible
            showLabel
            tps={makeTpsSnapshot({
              phase: 'idle',
              currentTps: Number.NaN,
              averageTps: -10,
              effectiveTps: Number.NEGATIVE_INFINITY,
              peakTps: Number.NaN,
              outputTokens: -99,
              ttftMs: Number.NaN,
              activeDecodeMs: -1000,
            })}
          />,
        );
      });
      expect(trigger.textContent).toContain('TPS —');
      expect(trigger.textContent).not.toMatch(/NaN|Infinity/);
      expect(document.body.querySelector('.v3-tps-popover')?.textContent).not.toMatch(
        /NaN|Infinity|-\d+(?:\.\d+)?\s*(?:s|tok)/,
      );
    });
  });

  describe('3. BaseBranchPicker.tsx Boundaries', () => {
    const SAMPLE_BRANCHES: GitBranchListItem[] = [
      { name: 'main', isCurrent: true, isRemote: false },
      { name: 'develop', isCurrent: false, isRemote: false },
      { name: 'release/v1', isCurrent: false, isRemote: true },
    ];

    it('implements Two-Stage Topmost Escape (clear query -> close picker -> parent modal), yields to higher modal (desktop & mobile z>125), ConfirmArm, and IME 229', async () => {
      vi.spyOn(projectsApi, 'branches').mockResolvedValue({
        source: 'live',
        branches: SAMPLE_BRANCHES,
      });

      const onParentClose = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderDesktopInModal = (showHigherModal: boolean) => {
        act(() => {
          root.render(
            <div>
              <HostModalHarness open={true} zIndex={100} onClose={onParentClose}>
                <BaseBranchPicker projectId="prj_1" value="main" onChange={vi.fn()} />
                <ConfirmArmProbe />
              </HostModalHarness>
              {showHigherModal && (
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-label="Higher Desktop Modal"
                  style={{ zIndex: 150 }}
                >
                  <button type="button">Top</button>
                </div>
              )}
            </div>,
          );
        });
      };

      renderDesktopInModal(false);
      await flushMicrotasks();

      const trigger = container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!;
      act(() => {
        trigger.focus();
        trigger.click();
      });

      const searchInput = document.body.querySelector<HTMLInputElement>(
        '.v3-branch-popover .v3-model-search-input',
      )!;
      expect(searchInput).toBeTruthy();

      // Type a query and test guards before Escape stages
      act(() => {
        setNativeInputValue(searchInput, 'dev');
      });
      expect(searchInput.value).toBe('dev');

      // Higher modal over host modal -> Escape yields (query intact, picker open, parent open)
      renderDesktopInModal(true);
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(searchInput.value).toBe('dev');
      expect(document.body.querySelector('.v3-branch-popover')).not.toBeNull();
      expect(onParentClose).not.toHaveBeenCalled();
      renderDesktopInModal(false);

      // Active ConfirmArm -> Escape yields to ConfirmArm
      const armBtn = container.querySelector<HTMLButtonElement>('[data-testid="confirm-arm-probe"]')!;
      act(() => {
        armBtn.click();
      });
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(armBtn.textContent).toBe('IDLE');
      expect(searchInput.value).toBe('dev');
      expect(document.body.querySelector('.v3-branch-popover')).not.toBeNull();

      // IME composition / keyCode 229 ignored
      act(() => {
        dispatchKey(window, 'Escape', { composing: true });
        dispatchKey(window, 'Escape', { keyCode: 229 });
      });
      expect(searchInput.value).toBe('dev');

      // Stage 1 Escape: clears query, keeps picker open, refocuses search input, does NOT close parent modal
      act(() => {
        searchInput.blur();
        dispatchKey(window, 'Escape');
      });
      expect(searchInput.value).toBe('');
      expect(document.body.querySelector('.v3-branch-popover')).not.toBeNull();
      expect(document.activeElement).toBe(searchInput);
      expect(onParentClose).not.toHaveBeenCalled();

      // Stage 2 Escape: closes picker, restores focus to trigger, STILL does NOT close parent modal
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(document.body.querySelector('.v3-branch-popover')).toBeNull();
      expect(document.activeElement).toBe(trigger);
      expect(onParentClose).not.toHaveBeenCalled();

      // Stage 3 Escape: now parent host modal closes cleanly
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(onParentClose).toHaveBeenCalledTimes(1);

      // Mobile higher modal (z-index > 125) yields Escape on mobile sheet
      mockViewport(375, true);
      act(() => {
        root.render(
          <div>
            <BaseBranchPicker projectId="prj_1" value="main" onChange={vi.fn()} />
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Higher Mobile Confirm"
              style={{ zIndex: 140 }}
            >
              <button type="button">Confirm</button>
            </div>
          </div>,
        );
      });
      await flushMicrotasks();
      act(() => {
        container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!.click();
      });
      const mobileSheet = document.body.querySelector<HTMLElement>('.v3-branch-popover.is-mobile-sheet')!;
      expect(mobileSheet).toBeTruthy();
      expect(mobileSheet.style.zIndex).toBe('125');
      act(() => {
        dispatchKey(window, 'Escape');
      });
      expect(document.body.querySelector('.v3-branch-popover.is-mobile-sheet')).not.toBeNull();
    });

    it('B2: mobile sheet mounts aria-modal zIndex 125, traps Tab, focuses close button (not search), skips global pointerdown, and releases body lock on projectId -> null', async () => {
      mockViewport(375, true);
      vi.spyOn(projectsApi, 'branches').mockResolvedValue({
        source: 'live',
        branches: SAMPLE_BRANCHES,
      });
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(16);
        return 1;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderPicker = (projectId: string | null) => {
        act(() => {
          root.render(<BaseBranchPicker projectId={projectId} value="main" onChange={vi.fn()} />);
        });
      };

      renderPicker('prj_mobile');
      await flushMicrotasks();

      const trigger = container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!;
      act(() => {
        trigger.click();
      });

      const sheet = document.body.querySelector<HTMLElement>('.v3-branch-popover.is-mobile-sheet')!;
      expect(sheet).toBeTruthy();
      expect(sheet.getAttribute('role')).toBe('dialog');
      expect(sheet.getAttribute('aria-modal')).toBe('true');
      expect(sheet.style.zIndex).toBe('125');
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);

      // Initial focus must land on .v3-model-sheet-close (NOT the search input)
      const closeBtn = sheet.querySelector<HTMLButtonElement>('.v3-model-sheet-close')!;
      const searchInput = sheet.querySelector<HTMLInputElement>('.v3-model-search-input')!;
      expect(document.activeElement).toBe(closeBtn);
      expect(document.activeElement).not.toBe(searchInput);

      // Focus trap wraps Shift+Tab from first focusable to last focusable, and Tab from last back to first
      const focusables = Array.from(
        sheet.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'),
      );
      const firstFocusable = focusables[0]!;
      const lastFocusable = focusables[focusables.length - 1]!;
      expect(firstFocusable).toBe(closeBtn);

      act(() => {
        firstFocusable.focus();
        const ev = dispatchKey(window, 'Tab', { shiftKey: true });
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(document.activeElement).toBe(lastFocusable);

      act(() => {
        const ev = dispatchKey(window, 'Tab');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(document.activeElement).toBe(firstFocusable);

      // Mobile sheet skips global pointerdown listener (outside pointerdown must NOT dismiss)
      const outsideEl = document.createElement('div');
      document.body.appendChild(outsideEl);
      act(() => {
        dispatchPointerDown(outsideEl);
      });
      expect(document.body.querySelector('.v3-branch-popover.is-mobile-sheet')).not.toBeNull();

      // B2: transitioning projectId -> null while open immediately closes & releases body.v3-model-sheet-open
      renderPicker(null);
      expect(document.body.querySelector('.v3-branch-popover')).toBeNull();
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

      // Returning projectId must NOT spontaneously reopen the mobile sheet
      renderPicker('prj_mobile');
      await flushMicrotasks();
      expect(container.querySelector('.v3-branch-trigger')).not.toBeNull();
      expect(document.body.querySelector('.v3-branch-popover')).toBeNull();
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
    });

    it('isolates cross-project branches synchronously, discards stale responses, preserves cache on same-project refresh failure, and shows empty-state recovery CTAs', async () => {
      const staleRefreshA = createDeferred<{ source: 'live'; branches: GitBranchListItem[] }>();
      const loadB = createDeferred<{ source: 'live'; branches: GitBranchListItem[] }>();
      let prjACalls = 0;
      let prjBCalls = 0;

      const branchesSpy = vi.spyOn(projectsApi, 'branches').mockImplementation((projectId: string) => {
        if (projectId === 'prj_A') {
          prjACalls += 1;
          if (prjACalls === 1) {
            return Promise.resolve({
              source: 'live',
              branches: [
                { name: 'alpha-main', isCurrent: true, isRemote: false },
                { name: 'alpha-dev', isCurrent: false, isRemote: false },
              ],
            });
          }
          return staleRefreshA.promise;
        }
        if (projectId === 'prj_B') {
          prjBCalls += 1;
          if (prjBCalls === 1) return loadB.promise;
          if (prjBCalls === 2) return Promise.reject(new ApiError(503, 'Host offline'));
          return Promise.resolve({ source: 'live', branches: [] });
        }
        return Promise.resolve({ source: 'live', branches: [] });
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderPicker = (projectId: string) => {
        act(() => {
          root.render(<BaseBranchPicker projectId={projectId} value="" onChange={vi.fn()} />);
        });
      };

      renderPicker('prj_A');
      await flushMicrotasks();

      act(() => {
        container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!.click();
      });
      expect(document.body.querySelector('.v3-branch-list')?.textContent).toContain('alpha-main');

      // Kick off a slow refresh on prj_A, then immediately switch to prj_B
      act(() => {
        document.body
          .querySelector<HTMLButtonElement>('button[aria-label="刷新分支列表"]')!
          .click();
      });

      // Synchronous cross-project isolation: switching to prj_B immediately clears prj_A branches
      renderPicker('prj_B');
      expect(document.body.querySelector('.v3-branch-list')?.textContent).not.toContain('alpha-main');

      // Stale prj_A resolution must be discarded
      await act(async () => {
        staleRefreshA.resolve({
          source: 'live',
          branches: [{ name: 'stale-alpha-leak', isCurrent: true, isRemote: false }],
        });
        await Promise.resolve();
      });
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-branch-list')?.textContent).not.toContain(
        'stale-alpha-leak',
      );

      // Resolving prj_B renders beta-main
      await act(async () => {
        loadB.resolve({
          source: 'live',
          branches: [{ name: 'beta-main', isCurrent: true, isRemote: false }],
        });
        await Promise.resolve();
      });
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-branch-list')?.textContent).toContain('beta-main');

      // Same-project manual refresh failure preserves cached beta-main alongside inline role="alert" retry banner
      act(() => {
        document.body
          .querySelector<HTMLButtonElement>('button[aria-label="刷新分支列表"]')!
          .click();
      });
      await flushMicrotasks();

      const inlineAlert = document.body.querySelector<HTMLElement>(
        '.v3-branch-error-banner[role="alert"]',
      )!;
      expect(inlineAlert).toBeTruthy();
      expect(inlineAlert.textContent).toContain('离线');
      expect(document.body.querySelector('.v3-branch-list')?.textContent).toContain('beta-main');

      // Clicking retry recovers with empty branches -> shows "刷新重试" empty-state CTA
      act(() => {
        inlineAlert.querySelector<HTMLButtonElement>('.v3-branch-retry-btn')!.click();
      });
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-branch-error-banner')).toBeNull();
      const emptyRefreshBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('.v3-branch-list button'),
      ).find((b) => b.textContent?.trim() === '刷新重试');
      expect(emptyRefreshBtn).toBeTruthy();

      const callsBeforeEmptyRetry = branchesSpy.mock.calls.length;
      act(() => {
        emptyRefreshBtn!.click();
      });
      await flushMicrotasks();
      expect(branchesSpy.mock.calls.length).toBeGreaterThan(callsBeforeEmptyRetry);

      // Typing invalid git ref where totalOptions === 0 shows "清空筛选" CTA
      const searchInput = document.body.querySelector<HTMLInputElement>('.v3-model-search-input')!;
      act(() => {
        setNativeInputValue(searchInput, 'bad..branch');
      });
      const clearFilterBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('.v3-branch-list button'),
      ).find((b) => b.textContent?.trim() === '清空筛选');
      expect(clearFilterBtn).toBeTruthy();
      act(() => {
        clearFilterBtn!.click();
      });
      expect(searchInput.value).toBe('');
    });

    it('wires Combobox ARIA + ArrowDown/ArrowUp/Home/End activedescendant, single non-nested role="alert" on invalid git ref, and Enter preventDefault even when totalOptions === 0', async () => {
      vi.spyOn(projectsApi, 'branches').mockResolvedValue({
        source: 'live',
        branches: SAMPLE_BRANCHES,
      });

      const onChange = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<BaseBranchPicker projectId="prj_aria" value="main" onChange={onChange} />);
      });
      await flushMicrotasks();

      act(() => {
        container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!.click();
      });

      const popover = document.body.querySelector<HTMLElement>('.v3-branch-popover')!;
      const combobox = popover.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      const listbox = popover.querySelector<HTMLElement>('[role="listbox"]')!;
      expect(combobox).toBeTruthy();
      expect(listbox).toBeTruthy();
      expect(combobox.getAttribute('aria-expanded')).toBe('true');
      expect(combobox.getAttribute('aria-controls')).toBe(listbox.id);

      const getActiveId = () => combobox.getAttribute('aria-activedescendant');
      expect(getActiveId()).toBe(`${listbox.id}-opt-0`);

      act(() => {
        dispatchKey(combobox, 'ArrowDown');
      });
      expect(getActiveId()).toBe(`${listbox.id}-opt-1`);
      expect(document.getElementById(`${listbox.id}-opt-1`)?.classList.contains('focused')).toBe(true);

      act(() => {
        dispatchKey(combobox, 'End');
      });
      expect(getActiveId()).toBe(`${listbox.id}-opt-2`);

      act(() => {
        dispatchKey(combobox, 'ArrowUp');
      });
      expect(getActiveId()).toBe(`${listbox.id}-opt-1`);

      act(() => {
        dispatchKey(combobox, 'Home');
      });
      expect(getActiveId()).toBe(`${listbox.id}-opt-0`);

      // IME Enter must NOT commit branch
      act(() => {
        dispatchKey(combobox, 'Enter', { composing: true });
        dispatchKey(combobox, 'Enter', { keyCode: 229 });
      });
      expect(onChange).not.toHaveBeenCalled();

      // Invalid git ref sets aria-invalid + aria-describedby with single non-nested role="alert"
      act(() => {
        setNativeInputValue(combobox, 'feat..invalid');
      });
      expect(combobox.getAttribute('aria-invalid')).toBe('true');
      const describedBy = combobox.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      const hintWrap = document.getElementById(describedBy!);
      expect(hintWrap?.classList.contains('v3-branch-invalid-hint')).toBe(true);

      const alerts = popover.querySelectorAll('[role="alert"]');
      expect(alerts).toHaveLength(1);
      expect(popover.querySelector('[role="alert"] [role="alert"]')).toBeNull();

      // Enter calls preventDefault() even when totalOptions === 0 (prevents parent form submission)
      let enterEv!: KeyboardEvent;
      act(() => {
        enterEv = dispatchKey(combobox, 'Enter');
      });
      expect(enterEv.defaultPrevented).toBe(true);
      expect(onChange).not.toHaveBeenCalled();
      expect(document.body.querySelector('.v3-branch-popover')).not.toBeNull();
    });

    it('B1: desktop BaseBranchPicker inside modal card swallows direct backdrop scrim click once and NEVER swallows card buttons', async () => {
      vi.spyOn(projectsApi, 'branches').mockResolvedValue({
        source: 'live',
        branches: SAMPLE_BRANCHES,
      });

      const backdropClick = vi.fn();
      const cardBtnClick = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <div
            className="v3-modal-backdrop"
            onClick={(e) => {
              if (e.target === e.currentTarget) backdropClick();
            }}
          >
            <div className="v3-modal-card">
              <BaseBranchPicker projectId="prj_b1" value="main" onChange={vi.fn()} />
              <button type="button" data-testid="branch-card-btn" onClick={cardBtnClick}>
                Modal Submit
              </button>
            </div>
          </div>,
        );
      });
      await flushMicrotasks();

      const trigger = container.querySelector<HTMLButtonElement>('.v3-branch-trigger')!;
      const backdrop = container.querySelector<HTMLDivElement>('.v3-modal-backdrop')!;
      const cardBtn = container.querySelector<HTMLButtonElement>('[data-testid="branch-card-btn"]')!;

      // Button inside .v3-modal-card is NEVER swallowed
      act(() => {
        trigger.click();
      });
      expect(document.body.querySelector('.v3-branch-popover')).not.toBeNull();
      act(() => {
        dispatchPointerDown(cardBtn);
        cardBtn.click();
      });
      expect(document.body.querySelector('.v3-branch-popover')).toBeNull();
      expect(cardBtnClick).toHaveBeenCalledTimes(1);

      // Direct .v3-modal-backdrop scrim click is swallowed once
      act(() => {
        trigger.click();
      });
      act(() => {
        dispatchPointerDown(backdrop);
        backdrop.click();
      });
      expect(document.body.querySelector('.v3-branch-popover')).toBeNull();
      expect(backdropClick).not.toHaveBeenCalled();

      // Next scrim click works normally
      act(() => {
        backdrop.click();
      });
      expect(backdropClick).toHaveBeenCalledTimes(1);
    });
  });

  describe('4. SwitchPreflightUI.tsx Boundaries', () => {
    it('B4: SwitchPreflightModal runGuardedAction blocks same-tick double-clicks, locks async actions (resolve/reject with zero unhandled rejection), invalidates stale preflight seq, and restores busyRef from live busyPropRef', async () => {
      mockViewport(375, true); // Enable useBackDismiss so popstate locking is verified too
      const unhandledSpy = vi.fn();
      process.on('unhandledRejection', unhandledSpy);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      try {
        // Part A: Same-tick sync double-click only invokes callback once
        const syncConfirm = vi.fn();
        const onClose = vi.fn();
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={makePreflight()}
              actionLabel="仍切换至待命"
              onConfirmProceed={syncConfirm}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });

        const getConfirmBtn = () =>
          Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-switch-preflight-foot button')).find(
            (b) => b.textContent?.includes('仍切换至待命') || b.textContent?.includes('切换处理中'),
          )!;

        act(() => {
          const btn = getConfirmBtn();
          btn.click();
          btn.click();
        });
        expect(syncConfirm).toHaveBeenCalledTimes(1);

        // Part B: Async Promise locks buttons / Escape / Back / backdrop until rejected (zero unhandled rejection)
        const deferredReject = createDeferred<void>();
        const asyncRejectConfirm = vi.fn(() => deferredReject.promise);
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={makePreflight()}
              actionLabel="仍切换至待命"
              onConfirmProceed={asyncRejectConfirm}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });

        act(() => {
          getConfirmBtn().click();
          getConfirmBtn().click();
        });
        expect(asyncRejectConfirm).toHaveBeenCalledTimes(1);

        const dialog = container.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog.getAttribute('aria-busy')).toBe('true');
        expect(getConfirmBtn().disabled).toBe(true);

        // Escape, Back (popstate), and backdrop click are ALL blocked while Promise is pending
        act(() => {
          dispatchKey(window, 'Escape');
          window.dispatchEvent(new PopStateEvent('popstate'));
          dialog.click();
        });
        expect(onClose).not.toHaveBeenCalled();

        // Reject settles cleanly with zero unhandledRejection and unlocks UI
        await act(async () => {
          deferredReject.reject(new Error('network flap'));
          await Promise.resolve();
        });
        await flushMicrotasks();
        expect(unhandledSpy).not.toHaveBeenCalled();
        expect(dialog.getAttribute('aria-busy')).toBeNull();
        expect(getConfirmBtn().disabled).toBe(false);

        // Part C: Changing `preflight` invalidates stale Promise A's unlock via actionSeqRef
        const promiseA = createDeferred<void>();
        const promiseB = createDeferred<void>();
        const preflightA = makePreflight({ targetHarness: 'antigravity' });
        const preflightB = makePreflight({ targetHarness: 'droid' });
        const confirmA = vi.fn(() => promiseA.promise);
        const confirmB = vi.fn(() => promiseB.promise);

        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={preflightA}
              actionLabel="仍切换至待命"
              onConfirmProceed={confirmA}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });
        act(() => {
          getConfirmBtn().click();
        });
        expect(confirmA).toHaveBeenCalledTimes(1);
        expect(dialog.getAttribute('aria-busy')).toBe('true');

        // Swap to preflightB while Promise A is still pending -> unlocks for preflightB, then start Promise B
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={preflightB}
              actionLabel="仍切换至待命"
              onConfirmProceed={confirmB}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });
        expect(dialog.getAttribute('aria-busy')).toBeNull();
        act(() => {
          getConfirmBtn().click();
        });
        expect(confirmB).toHaveBeenCalledTimes(1);
        expect(dialog.getAttribute('aria-busy')).toBe('true');

        // Settling stale Promise A MUST NOT unlock in-flight Promise B
        await act(async () => {
          promiseA.resolve();
          await Promise.resolve();
        });
        await flushMicrotasks();
        expect(dialog.getAttribute('aria-busy')).toBe('true');
        expect(getConfirmBtn().disabled).toBe(true);

        // Settling Promise B unlocks cleanly
        await act(async () => {
          promiseB.resolve();
          await Promise.resolve();
        });
        await flushMicrotasks();
        expect(dialog.getAttribute('aria-busy')).toBeNull();
        expect(getConfirmBtn().disabled).toBe(false);

        // Part D: Live busyPropRef restoration (busy flips true while Promise C is in-flight)
        const promiseC = createDeferred<void>();
        const confirmC = vi.fn(() => promiseC.promise);
        const preflightC = makePreflight({ targetHarness: 'claude' });
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={preflightC}
              actionLabel="仍切换至待命"
              busy={false}
              onConfirmProceed={confirmC}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });
        act(() => {
          getConfirmBtn().click();
        });

        // External `busy` becomes true before Promise C resolves
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={preflightC}
              actionLabel="仍切换至待命"
              busy={true}
              onConfirmProceed={confirmC}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });
        await act(async () => {
          promiseC.resolve();
          await Promise.resolve();
        });
        await flushMicrotasks();

        // busyRef MUST remain true (restored from live busyPropRef), blocking Back and Escape
        expect(dialog.getAttribute('aria-busy')).toBe('true');
        act(() => {
          window.dispatchEvent(new PopStateEvent('popstate'));
          dispatchKey(window, 'Escape');
        });
        expect(onClose).not.toHaveBeenCalled();

        // Once busy returns to false, Back popstate dismisses cleanly and drains sentinel stack
        act(() => {
          root.render(
            <SwitchPreflightModal
              preflight={preflightC}
              actionLabel="仍切换至待命"
              busy={false}
              onConfirmProceed={confirmC}
              onSelectAlternative={vi.fn()}
              onClose={onClose}
            />,
          );
        });
        act(() => {
          window.dispatchEvent(new PopStateEvent('popstate'));
        });
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally {
        process.off('unhandledRejection', unhandledSpy);
      }
    });

    it('enforces non-portaled SwitchPreflightModal A11y (h2 aria-labelledby, aria-busy, zIndex 136) and StagedSwitchBanner .cc-staged-switch-status wrapper', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <div>
            <SwitchPreflightModal
              preflight={makePreflight()}
              actionLabel="仍切换至待命"
              busy={true}
              onConfirmProceed={vi.fn()}
              onSelectAlternative={vi.fn()}
              onClose={vi.fn()}
            />
            <StagedSwitchBanner
              fromHarness="codex"
              targetHarness="claude"
              targetModel="opus"
              bridgeMcpNames={[]}
              bridgeSkillSlugs={[]}
              onResumeNow={vi.fn()}
            />
          </div>,
        );
      });

      // Non-portaled: SwitchPreflightModal renders inside container, NOT as a direct child of document.body
      const modalBackdrop = container.querySelector<HTMLElement>('.v3-switch-preflight-backdrop')!;
      expect(modalBackdrop).toBeTruthy();
      expect(modalBackdrop.parentElement).not.toBe(document.body);
      expect(modalBackdrop.getAttribute('role')).toBe('dialog');
      expect(modalBackdrop.getAttribute('aria-modal')).toBe('true');
      expect(modalBackdrop.getAttribute('aria-busy')).toBe('true');
      expect(modalBackdrop.style.zIndex).toBe('136');

      const labelledBy = modalBackdrop.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      const heading = document.getElementById(labelledBy!)!;
      expect(heading).toBeTruthy();
      expect(container.contains(heading)).toBe(true);
      expect(heading.tagName).toBe('H2');
      expect(heading.classList.contains('v3-switch-preflight-title')).toBe(true);

      // StagedSwitchBanner wraps role="status" inside .cc-staged-switch-status (no display: contents)
      const statusWrap = container.querySelector<HTMLElement>('.cc-staged-switch-status')!;
      expect(statusWrap).toBeTruthy();
      expect(statusWrap.getAttribute('role')).toBe('status');
      expect(statusWrap.getAttribute('aria-live')).toBe('polite');
      expect(statusWrap.style.display).not.toBe('contents');
    });

    it('N3: StagedSwitchBanner error-close has zero inline style, recovers focus to resume CTA via rAF, and resets dismissedError across resuming false -> true -> false', () => {
      const rafCallbacks: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const onClearError = vi.fn();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderBanner = (resuming: boolean, resumeError: string | null) => {
        act(() => {
          root.render(
            <StagedSwitchBanner
              fromHarness="codex"
              targetHarness="claude"
              targetModel="opus"
              bridgeMcpNames={[]}
              bridgeSkillSlugs={[]}
              resuming={resuming}
              resumeError={resumeError}
              onClearError={onClearError}
              onResumeNow={vi.fn()}
              onCancel={vi.fn()}
            />,
          );
        });
      };

      renderBanner(false, 'host timeout');

      const closeErrBtn = container.querySelector<HTMLButtonElement>(
        '.cc-staged-switch-error-close',
      )!;
      const resumeBtn = container.querySelector<HTMLButtonElement>(
        '.cc-staged-switch-primary-btn',
      )!;
      expect(closeErrBtn).toBeTruthy();
      expect(closeErrBtn.getAttribute('style')).toBeNull();

      // Dismiss error -> hides alert, invokes onClearError, and rAF restores focus to resumeBtnRef
      act(() => {
        closeErrBtn.focus();
        closeErrBtn.click();
      });
      expect(onClearError).toHaveBeenCalledTimes(1);
      expect(container.querySelector('.cc-staged-switch-error[role="alert"]')).toBeNull();
      expect(rafCallbacks.length).toBeGreaterThan(0);

      act(() => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()!(16);
        }
      });
      expect(document.activeElement).toBe(resumeBtn);

      // Simulate retry cycle (resuming: false -> true -> false) with identical error string -> re-appears!
      renderBanner(true, 'host timeout');
      expect(container.querySelector('.cc-staged-switch-error[role="alert"]')).toBeNull();

      renderBanner(false, 'host timeout');
      const reappearedAlert = container.querySelector<HTMLElement>(
        '.cc-staged-switch-error[role="alert"]',
      );
      expect(reappearedAlert).toBeTruthy();
      expect(reappearedAlert?.textContent).toContain('host timeout');
    });
  });

  describe('5. Static CSS & 6-Theme WCAG AA Hygiene (theme.css)', () => {
    const themeCss = fs.readFileSync(
      path.resolve(__dirname, '../../../styles/theme.css'),
      'utf8',
    );

    it('guards base .v3-ctx-ring-btn:hover & .v3-tps-pill-btn:hover inside @media (hover: hover), removes hardcoded rgba(52, 211, 153, 0.34), and keeps Round 8 .cc-staged-switch-error-close untouched', () => {
      // Zero hardcoded emerald rgba(52, 211, 153, 0.34) anywhere in theme.css
      expect(themeCss).not.toMatch(/rgba\(\s*52\s*,\s*211\s*,\s*153\s*,\s*0?\.34\s*\)/);

      // Zero --surface-hover anywhere in theme.css
      expect(themeCss).not.toContain('--surface-hover');

      // Base :hover rules must NOT exist outside @media (hover: hover)
      const outsideHoverMedia = stripBalancedMediaBlocks(
        themeCss,
        /@media\s*\(hover:\s*hover\)\s*\{/,
      );
      expect(outsideHoverMedia).not.toMatch(/\.v3-ctx-ring-btn(?:\.is-\w+)?:hover\b/);
      expect(outsideHoverMedia).not.toMatch(/\.v3-tps-pill-btn(?:\.is-\w+)?:hover\b/);

      // Both base :hover rules ARE present inside @media (hover: hover)
      const hoverMediaBodies = extractBalancedMediaBodies(
        themeCss,
        /@media\s*\(hover:\s*hover\)\s*\{/,
      ).join('\n');
      expect(hoverMediaBodies).toContain('.v3-ctx-ring-btn:hover');
      expect(hoverMediaBodies).toContain('.v3-tps-pill-btn:hover');

      // Round 8 .cc-mini-btn.cc-staged-switch-error-close 36px touch rule remains intact
      expect(themeCss).toMatch(
        /\.cc-mini-btn\.cc-staged-switch-error-close\s*\{[^}]*min-width:\s*36px\s*!important\s*;[^}]*min-height:\s*36px\s*!important\s*;/s,
      );
    });

    it('enforces Round 18 tail block placement, token/media-query hygiene, z-index 130, single amberwash, 40/44px coarse targets, Monochrome 4-8px radii, and 6-theme contrast', () => {
      const r17Idx = themeCss.indexOf(
        '/* ─── Round 17: Markdown, CodeHighlight, Mermaid & Typography ─── */',
      );
      const r18Idx = themeCss.indexOf(
        '/* ─── Round 18: Composer Popovers (ContextUsageRing, ModelTpsBadge, BaseBranchPicker) & SwitchPreflightUI ─── */',
      );
      const finalReducedMotionIdx = themeCss.lastIndexOf(
        '@media (prefers-reduced-motion: reduce)',
      );

      expect(r17Idx).toBeGreaterThan(-1);
      expect(r18Idx).toBeGreaterThan(r17Idx);
      expect(finalReducedMotionIdx).toBeGreaterThan(r18Idx);

      const r18Block = themeCss.slice(r18Idx, finalReducedMotionIdx);

      // Forbidden patterns inside Round 18 block
      expect(r18Block).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(r18Block).not.toContain('@media (hover: none), (pointer: coarse)');
      expect(r18Block).not.toContain(
        '@media (max-width: 860px), (max-height: 560px) and (pointer: coarse)',
      );
      expect(r18Block).not.toMatch(/@media\s*\(max-width:\s*640px\)\s*\{/);
      expect(r18Block).not.toContain('--surface-hover');
      expect(r18Block).not.toContain('.cc-mini-btn.cc-staged-switch-error-close');
      expect(r18Block).not.toMatch(/\.cc-staged-switch-status\s*\{[^}]*display:\s*contents/s);
      expect(r18Block).toMatch(/\.cc-staged-switch-status\s*\{[^}]*display:\s*flex\s*;/s);

      // Portal z-index 130 !important for BaseBranchPicker
      expect(r18Block).toMatch(
        /\.v3-branch-popover\.is-fixed-portal[\s\S]*?\{[^}]*z-index:\s*130\s*!important\s*;/,
      );

      // Removes double --amberwash on nested error badge
      expect(r18Block).toMatch(
        /\.v3-branch-trigger\.is-warning\s+\.v3-branch-src-tag\.is-error\s*\{[^}]*background:\s*transparent\s*;/s,
      );

      // Coarse pointer targets lifted to 40px / 44px !important
      const coarseBodies = extractBalancedMediaBodies(
        r18Block,
        /@media\s*\(pointer:\s*coarse\),\s*\(hover:\s*none\)\s*\{/,
      ).join('\n');
      expect(coarseBodies.length).toBeGreaterThan(0);
      expect(coarseBodies).toMatch(/min-width:\s*40px\s*!important\s*;/);
      expect(coarseBodies).toMatch(/min-height:\s*40px\s*!important\s*;/);
      expect(coarseBodies).toMatch(
        /\.v3-branch-popover\.is-mobile-sheet\s+\.v3-model-row,\s*\.v3-switch-preflight-foot\s+\.cc-btn\s*\{[^}]*min-height:\s*44px\s*!important\s*;/s,
      );

      // Monochrome precision 4-8px architectural radii
      expect(r18Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-ctx-ring-popover[\s\S]*?border-radius:\s*8px\s*;/,
      );
      expect(r18Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-branch-popover\.is-mobile-sheet\s*\{[^}]*border-radius:\s*8px\s+8px\s+0\s+0\s*!important\s*;/s,
      );
      expect(r18Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-ctx-bill-cell[\s\S]*?border-radius:\s*6px\s*;/,
      );
      expect(r18Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-ctx-ring-btn[\s\S]*?border-radius:\s*4px\s*;/,
      );

      // 6-Theme WCAG AA contrast coverage (Light, Dark Chromatic, Dark Monochrome)
      expect(r18Block).toContain(":root[data-theme='light'] .v3-ctx-ring-btn.is-warning");
      expect(r18Block).toContain(":root:not([data-theme='light']) .v3-ctx-ring-btn.is-warning");
      expect(r18Block).toContain(
        ":root:not([data-theme='light'])[data-theme-preset='monochrome'] .v3-ctx-ring-btn.is-warning",
      );
    });
  });
});
