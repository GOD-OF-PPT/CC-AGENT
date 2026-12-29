// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasActiveConfirmArm, useConfirmArm } from '../../../components/ui/ConfirmArm';
import type { ThreadCheckpointItem } from '../../../lib/api';
import { VISUAL_VIEWPORT_EVENT } from '../../../lib/mobileTouch';
import { AssistantMessageActions, UserMessageActions } from './MessageActions';
import { MessageRail, type MessageRailItem } from './MessageRail';
import { SelectionToolbar } from './SelectionToolbar';
import { TimelineFindBar } from './TimelineFindBar';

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

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function mockViewport(width: number, pointer: 'fine' | 'coarse', height = 800): () => void {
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
      let matches = false;
      if (query.includes('prefers-reduced-motion')) {
        matches = false;
      } else if (maxWidthMatch) {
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
    if (origWidthDesc) {
      Object.defineProperty(window, 'innerWidth', origWidthDesc);
    }
    if (origHeightDesc) {
      Object.defineProperty(window, 'innerHeight', origHeightDesc);
    }
    if (origMatchMediaDesc) {
      Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
    }
  };
}

function mockVisualViewport(vv: {
  offsetLeft: number;
  offsetTop: number;
  width: number;
  height: number;
  scale?: number;
}): () => void {
  const origDesc = Object.getOwnPropertyDescriptor(window, 'visualViewport');
  Object.defineProperty(window, 'visualViewport', {
    configurable: true,
    value: {
      offsetLeft: vv.offsetLeft,
      offsetTop: vv.offsetTop,
      width: vv.width,
      height: vv.height,
      scale: vv.scale ?? 1,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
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
  const origUa = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
  const origUaData = Object.getOwnPropertyDescriptor(navigator, 'userAgentData');

  Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: undefined });

  return () => {
    if (origPlatform) Object.defineProperty(navigator, 'platform', origPlatform);
    if (origUa) Object.defineProperty(navigator, 'userAgent', origUa);
    if (origUaData) {
      Object.defineProperty(navigator, 'userAgentData', origUaData);
    } else {
      delete (navigator as unknown as { userAgentData?: unknown }).userAgentData;
    }
  };
}

function mockClipboard(options: {
  writeText?: (text: string) => Promise<void>;
  execCommand?: (cmd: string) => boolean;
  isSecureContext?: boolean;
}): () => void {
  const origSecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
  const origClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const origExec = (document as { execCommand?: (cmd: string) => boolean }).execCommand;

  Object.defineProperty(window, 'isSecureContext', {
    configurable: true,
    value: options.isSecureContext ?? Boolean(options.writeText),
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: options.writeText ? { writeText: options.writeText } : undefined,
  });
  if (options.execCommand) {
    (document as { execCommand?: (cmd: string) => boolean }).execCommand = options.execCommand;
  }

  return () => {
    if (origSecure) {
      Object.defineProperty(window, 'isSecureContext', origSecure);
    } else {
      delete (window as { isSecureContext?: unknown }).isSecureContext;
    }
    if (origClipboard) {
      Object.defineProperty(navigator, 'clipboard', origClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    if (origExec !== undefined) {
      (document as { execCommand?: (cmd: string) => boolean }).execCommand = origExec;
    } else {
      delete (document as { execCommand?: unknown }).execCommand;
    }
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    keyCode?: number;
    isComposing?: boolean;
    shiftKey?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    shiftKey: opts.shiftKey ?? false,
    metaKey: opts.metaKey ?? false,
    ctrlKey: opts.ctrlKey ?? false,
    altKey: opts.altKey ?? false,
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

function dispatchPointerDown(target: EventTarget, pointerType = 'touch'): Event {
  const ev =
    typeof PointerEvent !== 'undefined'
      ? new PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerType })
      : Object.assign(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }), {
          pointerType,
        });
  target.dispatchEvent(ev);
  return ev;
}

function makeDomRect(rect: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    x: rect.left,
    y: rect.top,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.left + rect.width,
    bottom: rect.top + rect.height,
    toJSON: () => ({}),
  } as DOMRect;
}

function makeCheckpoint(overrides: Partial<ThreadCheckpointItem> = {}): ThreadCheckpointItem {
  return {
    id: overrides.id ?? 'cp_1',
    taskId: overrides.taskId ?? 'task_1',
    turnSeq: overrides.turnSeq ?? 2,
    refName: overrides.refName ?? 'refs/cc/cp-2',
    baseCommit: overrides.baseCommit ?? 'abc1234',
    authoredFiles: overrides.authoredFiles ?? ['src/app.ts'],
    additions: overrides.additions ?? 10,
    deletions: overrides.deletions ?? 2,
    status: overrides.status ?? 'ready',
    label: overrides.label ?? '前置快照',
    createdAt: overrides.createdAt ?? '2026-12-28T10:00:00.000Z',
  };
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

function ConfirmArmProbe() {
  const arm = useConfirmArm(3500);
  return (
    <button
      type="button"
      data-testid="confirm-arm-probe"
      data-armed={arm.armed ? '1' : '0'}
      onClick={() => arm.trigger(() => {})}
    >
      {arm.armed ? '确认?' : '武装'}
    </button>
  );
}

const mountedRoots: Root[] = [];
const cleanups: Array<() => void> = [];

function registerCleanup(fn: () => void): void {
  cleanups.push(fn);
}

function mountRoot(container: HTMLElement): Root {
  const root = createRoot(container);
  mountedRoots.push(root);
  return root;
}

afterEach(() => {
  while (mountedRoots.length > 0) {
    const root = mountedRoots.pop()!;
    try {
      act(() => root.unmount());
    } catch {
      // already unmounted
    }
  }
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      // ignore cleanup error
    }
  }
  document.body.innerHTML = '';
  document.body.className = '';
  document.documentElement.removeAttribute('data-kb-open');
  document.documentElement.removeAttribute('data-overlay-open');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Round 16 — Timeline FindBar, SelectionToolbar, MessageActions & MessageRail Boundaries', () => {
  // =========================================================================
  // 1. TimelineFindBar Boundaries
  // =========================================================================
  describe('TimelineFindBar Boundaries (TimelineFindBar.tsx)', () => {
    it('1. preserves user-stepped activeIdx (clamped on shrink) without scrolling during streaming contentVersion updates, while scrolling once on query change or reopen', () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));
      const origScrollIntoView = Element.prototype.scrollIntoView;
      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;
      registerCleanup(() => {
        Element.prototype.scrollIntoView = origScrollIntoView;
      });
      let rafSeq = 0;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return ++rafSeq;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      function FindStreamHarness({
        open,
        blocks,
        contentVersion,
      }: {
        open: boolean;
        blocks: string[];
        contentVersion: number;
      }) {
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <div ref={containerRef}>
              {blocks.map((text, idx) => (
                <div key={idx} data-block-id={`blk_${idx}`}>
                  {text}
                </div>
              ))}
            </div>
            <TimelineFindBar
              open={open}
              onOpenChange={() => {}}
              containerRef={containerRef}
              contentVersion={contentVersion}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const initialBlocks = [
        'first alpha match',
        'second alpha match',
        'third alpha match and beta one',
        'fourth alpha match and beta two',
      ];

      act(() => {
        root.render(<FindStreamHarness open={true} blocks={initialBlocks} contentVersion={1} />);
      });

      const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
      act(() => {
        setInputValue(input, 'alpha');
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });

      const countEl = () => container.querySelector<HTMLElement>('.v3-find-count')!;
      expect(countEl().textContent).toBe('1/4');
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Step to match #3 (activeIdx = 2)
      const nextBtn = container.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配"]')!;
      act(() => {
        nextBtn.click();
        nextBtn.click();
      });
      expect(countEl().textContent).toBe('3/4');
      scrollSpy.mockClear();

      // Streaming appends another match (contentVersion 1 -> 2): keeps activeIdx=2 (3/5) and does NOT scroll
      act(() => {
        root.render(
          <FindStreamHarness
            open={true}
            blocks={[...initialBlocks, 'fifth alpha streamed']}
            contentVersion={2}
          />,
        );
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });
      expect(countEl().textContent).toBe('3/5');
      expect(scrollSpy).not.toHaveBeenCalled();

      // Match count shrinks below activeIdx (5 -> 2): clamps activeIdx to 1 (2/2) and STILL does NOT scroll
      act(() => {
        root.render(
          <FindStreamHarness
            open={true}
            blocks={['alpha one beta one', 'alpha two beta two']}
            contentVersion={3}
          />,
        );
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });
      expect(countEl().textContent).toBe('2/2');
      expect(scrollSpy).not.toHaveBeenCalled();

      // Changing query scrolls once and resets activeIdx to 0
      act(() => {
        setInputValue(input, 'beta');
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });
      expect(countEl().textContent).toBe('1/2');
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Close (!open) then reopen (open) with preserved query -> scrolls once again
      scrollSpy.mockClear();
      act(() => {
        root.render(
          <FindStreamHarness
            open={false}
            blocks={['alpha one beta one', 'alpha two beta two']}
            contentVersion={3}
          />,
        );
      });
      expect(container.querySelector('.v3-find-bar')).toBeNull();
      act(() => {
        root.render(
          <FindStreamHarness
            open={true}
            blocks={['alpha one beta one', 'alpha two beta two']}
            contentVersion={3}
          />,
        );
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });
      expect(countEl().textContent).toBe('1/2');
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });

    it('2. runs immediate synchronous scan on Enter / Shift+Enter before 100ms debounce, cancels pending scan, excludes .v3-find-bar self text, and does not hijack Cmd/Ctrl+Shift+F', () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));
      const origScrollIntoView = Element.prototype.scrollIntoView;
      const scrollSpy = vi.fn();
      Element.prototype.scrollIntoView = scrollSpy;
      registerCleanup(() => {
        Element.prototype.scrollIntoView = origScrollIntoView;
      });
      let rafSeq = 0;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return ++rafSeq;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const onOpenChange = vi.fn();

      function SelfContainedFindHarness({ open }: { open: boolean }) {
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div className="cc-center-pane">
            {/* Mount TimelineFindBar INSIDE containerRef to verify self-exclusion */}
            <div ref={containerRef}>
              <div data-block-id="b1">消息一包含 清空 关键词和 gamma</div>
              <div data-block-id="b2">消息二包含 gamma</div>
              <div data-block-id="b3">消息三包含 gamma</div>
              <TimelineFindBar
                open={open}
                onOpenChange={onOpenChange}
                containerRef={containerRef}
                contentVersion={1}
              />
            </div>
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Part A: When closed, Cmd+Shift+F & Ctrl+Shift+F are NOT hijacked; plain Cmd+F opens FindBar
      act(() => {
        root.render(<SelfContainedFindHarness open={false} />);
      });
      const cmdShiftF = dispatchKeyDown(window, 'f', { metaKey: true, shiftKey: true });
      const ctrlShiftF = dispatchKeyDown(window, 'F', { ctrlKey: true, shiftKey: true });
      expect(cmdShiftF.defaultPrevented).toBe(false);
      expect(ctrlShiftF.defaultPrevented).toBe(false);
      expect(onOpenChange).not.toHaveBeenCalled();

      const cmdF = dispatchKeyDown(window, 'f', { metaKey: true });
      expect(cmdF.defaultPrevented).toBe(true);
      expect(onOpenChange).toHaveBeenCalledWith(true);

      // Part B: Open FindBar, type '清空' (which ALSO renders on the clear button inside .v3-find-bar)
      // and press Enter immediately BEFORE the 100ms debounce
      act(() => {
        root.render(<SelfContainedFindHarness open={true} />);
      });
      const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
      scrollSpy.mockClear();

      act(() => {
        setInputValue(input, '清空');
      });
      // Immediately press Enter before advancing fake timers
      act(() => {
        dispatchKeyDown(input, 'Enter');
      });
      const countEl = container.querySelector<HTMLElement>('.v3-find-count')!;
      // Only 1 match (timeline block b1); the '清空' button text inside .v3-find-bar MUST be excluded
      expect(countEl.textContent).toBe('1/1');
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Advancing past 100ms debounce MUST NOT fire a redundant duplicate scan/scroll
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Part C: Type 'gamma' (3 matches) and press Shift+Enter immediately BEFORE 100ms -> jumps to last (3/3)
      scrollSpy.mockClear();
      act(() => {
        setInputValue(input, 'gamma');
      });
      act(() => {
        dispatchKeyDown(input, 'Enter', { shiftKey: true });
      });
      expect(countEl.textContent).toBe('3/3');
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(scrollSpy).toHaveBeenCalledTimes(1);
    });

    it('3. closes once on blurred Escape (single capture listener, zero double-fire) and yields to higher modal, active ConfirmArm, and child overlay popovers', () => {
      registerCleanup(mockViewport(1280, 'fine'));
      const onOpenChange = vi.fn();

      function EscapeIsolationHarness({
        showModal,
        childOverlay,
      }: {
        showModal?: boolean;
        childOverlay?: 'rewind' | 'selection' | 'rail' | null;
      }) {
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <button type="button" data-testid="outside-btn">
              外部按钮
            </button>
            <ConfirmArmProbe />
            <div ref={containerRef}>正文内容</div>
            <TimelineFindBar
              open={true}
              onOpenChange={onOpenChange}
              containerRef={containerRef}
              contentVersion={1}
            />
            {showModal && (
              <div role="dialog" aria-modal="true">
                <button type="button">高层弹窗按钮</button>
              </div>
            )}
            {childOverlay === 'rewind' && <div className="v3-rewind-confirm-pop">回退弹窗</div>}
            {childOverlay === 'selection' && <div className="v3-selection-toolbar">划词工具栏</div>}
            {childOverlay === 'rail' && <div className="v3-rail-hover-card">轮次预览卡</div>}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<EscapeIsolationHarness />);
      });

      const outsideBtn = container.querySelector<HTMLButtonElement>('[data-testid="outside-btn"]')!;
      outsideBtn.focus();
      expect(document.activeElement).toBe(outsideBtn);

      // 1. Blurred Escape closes FindBar exactly ONCE (no double-fire)
      act(() => {
        const ev = dispatchKeyDown(outsideBtn, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(onOpenChange).toHaveBeenCalledTimes(1);
      expect(onOpenChange).toHaveBeenCalledWith(false);

      // 2. Yields to higher aria-modal="true" dialog
      onOpenChange.mockClear();
      act(() => {
        root.render(<EscapeIsolationHarness showModal={true} />);
      });
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onOpenChange).not.toHaveBeenCalled();

      // 3. Yields to active ConfirmArm (first Escape disarms ConfirmArm without closing FindBar)
      act(() => {
        root.render(<EscapeIsolationHarness showModal={false} />);
      });
      const armBtn = container.querySelector<HTMLButtonElement>('[data-testid="confirm-arm-probe"]')!;
      act(() => {
        armBtn.click();
      });
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(onOpenChange).not.toHaveBeenCalled();

      // 4. Yields to visible .v3-rewind-confirm-pop, .v3-selection-toolbar, and .v3-rail-hover-card
      for (const childOverlay of ['rewind', 'selection', 'rail'] as const) {
        onOpenChange.mockClear();
        act(() => {
          root.render(<EscapeIsolationHarness childOverlay={childOverlay} />);
        });
        act(() => {
          dispatchKeyDown(window, 'Escape');
        });
        expect(onOpenChange, `must yield to ${childOverlay}`).not.toHaveBeenCalled();
      }

      // 5. Once blockers are gone, focused Escape still fires exactly once
      act(() => {
        root.render(<EscapeIsolationHarness childOverlay={null} />);
      });
      const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
      input.focus();
      act(() => {
        dispatchKeyDown(input, 'Escape');
      });
      expect(onOpenChange).toHaveBeenCalledTimes(1);
    });

    it('4. renders .is-no-match semantic class without inline red style and OS-adapted title hints with strict data-tip XOR title', () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));
      let rafSeq = 0;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return ++rafSeq;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      function Harness() {
        const containerRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <div ref={containerRef}>可命中示例内容</div>
            <TimelineFindBar
              open={true}
              onOpenChange={() => {}}
              containerRef={containerRef}
              contentVersion={1}
            />
          </div>
        );
      }

      // Part A: macOS platform -> Apple glyphs
      const restoreMac = mockNavigatorPlatform('MacIntel', 'Mozilla/5.0 (Macintosh; Intel Mac OS X)');
      registerCleanup(restoreMac);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<Harness />));

      const input = container.querySelector<HTMLInputElement>('.v3-find-input')!;
      act(() => {
        setInputValue(input, '不存在的查询词');
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });

      const countEl = container.querySelector<HTMLElement>('.v3-find-count')!;
      expect(countEl.textContent).toBe('无匹配');
      expect(countEl.classList.contains('is-no-match')).toBe(true);
      expect(countEl.getAttribute('style')).toBeNull();
      expect(countEl.style.color).toBe('');

      // Matching query clears .is-no-match
      const origScrollIntoView = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = vi.fn();
      registerCleanup(() => {
        Element.prototype.scrollIntoView = origScrollIntoView;
      });
      act(() => {
        setInputValue(input, '示例');
      });
      act(() => {
        vi.advanceTimersByTime(110);
      });
      expect(countEl.classList.contains('is-no-match')).toBe(false);
      expect(countEl.textContent).toBe('1/1');

      const macPrev = container.querySelector<HTMLButtonElement>('button[aria-label="上一个匹配"]')!;
      const macNext = container.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配"]')!;
      expect(macPrev.getAttribute('title')).toBe('上一个匹配 (⇧⏎)');
      expect(macNext.getAttribute('title')).toBe('下一个匹配 (⏎)');

      // Strict data-tip XOR title across every element inside .v3-find-bar
      const findBar = container.querySelector<HTMLElement>('.v3-find-bar')!;
      for (const el of Array.from(findBar.querySelectorAll<HTMLElement>('*'))) {
        expect(
          el.hasAttribute('data-tip') && el.hasAttribute('title'),
          `element <${el.tagName}> must not carry both data-tip and title`,
        ).toBe(false);
      }

      // Part B: Windows/Linux platform -> Shift+Enter / Enter labels
      restoreMac();
      const restoreWin = mockNavigatorPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      registerCleanup(restoreWin);

      const winContainer = document.createElement('div');
      document.body.appendChild(winContainer);
      const winRoot = mountRoot(winContainer);
      act(() => winRoot.render(<Harness />));

      const winPrev = winContainer.querySelector<HTMLButtonElement>('button[aria-label="上一个匹配"]')!;
      const winNext = winContainer.querySelector<HTMLButtonElement>('button[aria-label="下一个匹配"]')!;
      expect(winPrev.getAttribute('title')).toBe('上一个匹配 (Shift+Enter)');
      expect(winNext.getAttribute('title')).toBe('下一个匹配 (Enter)');
    });
  });

  // =========================================================================
  // 2. SelectionToolbar Boundaries
  // =========================================================================
  describe('SelectionToolbar Boundaries (SelectionToolbar.tsx)', () => {
    function setupMockSelection(
      textNode: Text,
      text: string,
      rect: { left: number; top: number; width: number; height: number },
    ) {
      const removeAllRanges = vi.fn();
      const selObj = {
        isCollapsed: false,
        rangeCount: 1,
        toString: () => text,
        getRangeAt: () => ({
          commonAncestorContainer: textNode,
          getBoundingClientRect: () => makeDomRect(rect),
        }),
        removeAllRanges,
      };
      vi.spyOn(window, 'getSelection').mockReturnValue(selObj as unknown as Selection);
      return { removeAllRanges };
    }

    it('5. suppresses evaluate() when a modal overlay is active and yields Escape to ConfirmArm, .v3-rewind-confirm-pop, higher modal, and IME', () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));

      function SelectionHarness({
        showModal,
        showRewindPop,
      }: {
        showModal?: boolean;
        showRewindPop?: boolean;
      }) {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <ConfirmArmProbe />
            <div ref={scrollRef}>
              <div data-msg-body="blk_sel_1">这是一段用于测试划词工具栏的长文本内容</div>
            </div>
            <SelectionToolbar scrollRef={scrollRef} onCite={vi.fn()} />
            {showModal && (
              <div role="dialog" aria-modal="true">
                <button type="button">高层模态弹窗</button>
              </div>
            )}
            {showRewindPop && <div className="v3-rewind-confirm-pop">回退确认弹窗</div>}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // 1. Active modal suppresses evaluate()
      act(() => root.render(<SelectionHarness showModal={true} />));
      const textNode = container.querySelector('[data-msg-body="blk_sel_1"]')!.firstChild as Text;
      setupMockSelection(textNode, '用于测试划词工具栏的长文本', {
        left: 200,
        top: 220,
        width: 140,
        height: 20,
      });

      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();

      // 2. Without modal, evaluate() opens toolbar
      act(() => root.render(<SelectionHarness showModal={false} />));
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // 3. Escape yields to IME (isComposing / keyCode 229)
      act(() => {
        dispatchKeyDown(window, 'Escape', { isComposing: true });
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // 4. Escape yields to active ConfirmArm (disarms arm without dismissing toolbar)
      const armBtn = container.querySelector<HTMLButtonElement>('[data-testid="confirm-arm-probe"]')!;
      act(() => armBtn.click());
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // 5. Escape yields to visible .v3-rewind-confirm-pop
      act(() => root.render(<SelectionHarness showRewindPop={true} />));
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // 6. Escape yields to a higher modal mounted after toolbar opened
      act(() => root.render(<SelectionHarness showModal={true} showRewindPop={false} />));
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // 7. Topmost clean Escape dismisses toolbar cleanly
      act(() => root.render(<SelectionHarness showModal={false} showRewindPop={false} />));
      act(() => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
    });

    it('6. guards double clipboard invocation via copyingRef, discards stale copy via copyOpSeqRef after scroll dismiss, and announces .is-ok/.is-fail via aria-live polite + .v3-sel-btn-label', async () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));

      const deferred1 = createDeferred<void>();
      const deferred2 = createDeferred<void>();
      let copyCalls = 0;
      const writeTextSpy = vi.fn(() => {
        copyCalls += 1;
        if (copyCalls === 1) return deferred1.promise;
        if (copyCalls === 2) return deferred2.promise;
        return Promise.reject(new Error('denied'));
      });
      registerCleanup(
        mockClipboard({
          writeText: writeTextSpy,
          execCommand: () => false,
          isSecureContext: true,
        }),
      );

      function Harness() {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div ref={scrollRef} data-testid="sel-scroll">
            <div data-msg-body="blk_copy_1">划词复制幂等性与过期序列测试文本</div>
            <SelectionToolbar scrollRef={scrollRef} onCite={vi.fn()} />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<Harness />));

      const scrollEl = container.querySelector<HTMLDivElement>('[data-testid="sel-scroll"]')!;
      const textNode = container.querySelector('[data-msg-body="blk_copy_1"]')!.firstChild as Text;
      setupMockSelection(textNode, '划词复制幂等性与过期序列', {
        left: 200,
        top: 240,
        width: 140,
        height: 20,
      });

      const openSelectionToolbar = () => {
        act(() => {
          document.dispatchEvent(new Event('selectionchange'));
          vi.advanceTimersByTime(100);
        });
      };

      openSelectionToolbar();

      // Both Cite and Copy buttons wrap text in .v3-sel-btn-label
      const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn'));
      expect(buttons).toHaveLength(2);
      expect(buttons[0]!.querySelector('.v3-sel-btn-label')?.textContent).toBe('❝ 引用');
      expect(buttons[1]!.querySelector('.v3-sel-btn-label')?.textContent).toBe('复制');

      const copyBtn = buttons[1]!;

      // Rapid double click triggers clipboard ONLY ONCE (synchronous copyingRef guard)
      act(() => {
        copyBtn.click();
        copyBtn.click();
      });
      expect(writeTextSpy).toHaveBeenCalledTimes(1);

      // Scroll >= 12px dismisses toolbar while copy #1 is still pending
      act(() => {
        scrollEl.scrollTop = 48;
        scrollEl.dispatchEvent(new Event('scroll'));
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();

      // Reopen toolbar with fresh selection, THEN resolve stale copy #1 -> MUST be discarded!
      openSelectionToolbar();
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      deferred1.resolve();
      await flushMicrotasks();

      const freshCopyBtn = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      const liveRegion = container.querySelector<HTMLElement>('.v3-sel-live-status')!;
      expect(liveRegion.getAttribute('role')).toBe('status');
      expect(liveRegion.getAttribute('aria-live')).toBe('polite');
      expect(freshCopyBtn.classList.contains('is-ok')).toBe(false);
      expect(liveRegion.textContent).toBe('');
      // Advancing 600ms MUST NOT auto-hide the reopened toolbar from stale copy #1's timer
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();

      // Now perform fresh copy #2 -> resolves ok -> .is-ok + polite announcement + 500ms hide
      act(() => {
        freshCopyBtn.click();
      });
      expect(writeTextSpy).toHaveBeenCalledTimes(2);
      deferred2.resolve();
      await flushMicrotasks();

      expect(freshCopyBtn.classList.contains('is-ok')).toBe(true);
      expect(freshCopyBtn.querySelector('.v3-sel-btn-label')?.textContent).toBe('已复制');
      expect(liveRegion.textContent).toBe('已复制选中内容');

      act(() => {
        vi.advanceTimersByTime(520);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();

      // Copy #3 fails -> .is-fail + polite failure announcement, persists past 500ms, hides at 1400ms
      openSelectionToolbar();
      const failCopyBtn = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      const failLive = container.querySelector<HTMLElement>('.v3-sel-live-status')!;
      act(() => {
        failCopyBtn.click();
      });
      await flushMicrotasks();

      expect(failCopyBtn.classList.contains('is-fail')).toBe(true);
      expect(failCopyBtn.querySelector('.v3-sel-btn-label')?.textContent).toBe('复制失败');
      expect(failLive.textContent).toBe('复制失败，请检查剪贴板权限');

      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();
      expect(failCopyBtn.classList.contains('is-fail')).toBe(true);
      expect(failLive.textContent).toBe('复制失败，请检查剪贴板权限');

      act(() => {
        vi.advanceTimersByTime(900);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
    });

    it('7. clamps against visualViewport offset/dimensions, centers on narrow viewports, and dismisses cleanly on VISUAL_VIEWPORT_EVENT with kbInset > 0', () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(375, 'fine', 667));
      registerCleanup(
        mockVisualViewport({
          offsetLeft: 24,
          offsetTop: 30,
          width: 375,
          height: 600,
        }),
      );

      function Harness() {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div ref={scrollRef}>
            <div data-msg-body="blk_vv_1">视口边界裁剪与虚拟键盘隐藏测试内容</div>
            <SelectionToolbar scrollRef={scrollRef} onCite={vi.fn()} />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<Harness />));

      const textNode = container.querySelector('[data-msg-body="blk_vv_1"]')!.firstChild as Text;
      // Anchor pushed off top-left beyond visualViewport offsetLeft/offsetTop
      setupMockSelection(textNode, '视口边界裁剪与虚拟键盘', {
        left: 2,
        top: 6,
        width: 10,
        height: 16,
      });

      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });

      const toolbar = container.querySelector<HTMLElement>('.v3-selection-toolbar')!;
      expect(toolbar).toBeTruthy();
      // minX = offsetLeft(24) + margin(8) + fallbackHalfW(84) = 116
      expect(Number.parseFloat(toolbar.style.left)).toBe(116);
      // minY = safeTop(30 + 8 = 38) + estH(36) = 74
      expect(Number.parseFloat(toolbar.style.top)).toBe(74);

      // Narrow viewport where measured toolbar width exceeds vw - 16 -> exact horizontal center (offsetLeft + vw / 2)
      const restoreNarrow = mockVisualViewport({
        offsetLeft: 10,
        offsetTop: 20,
        width: 220,
        height: 500,
      });
      registerCleanup(restoreNarrow);
      const origRect = HTMLElement.prototype.getBoundingClientRect;
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: HTMLElement,
      ) {
        if (this.classList.contains('v3-selection-toolbar')) {
          return makeDomRect({ left: 0, top: 0, width: 216, height: 44 });
        }
        return origRect.call(this);
      });

      // kbInset === 0 re-evaluates & re-clamps (does NOT dismiss)
      act(() => {
        window.dispatchEvent(new CustomEvent(VISUAL_VIEWPORT_EVENT, { detail: { kbInset: 0 } }));
      });
      const centeredToolbar = container.querySelector<HTMLElement>('.v3-selection-toolbar')!;
      expect(centeredToolbar).toBeTruthy();
      // offsetLeft(10) + vw(220) / 2 = 120
      expect(Number.parseFloat(centeredToolbar.style.left)).toBe(120);

      // kbInset > 0 dismisses toolbar cleanly
      act(() => {
        window.dispatchEvent(new CustomEvent(VISUAL_VIEWPORT_EVENT, { detail: { kbInset: 260 } }));
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
    });

    it('19. preserves 500ms/1400ms post-copy receipt when <textarea> fallback collapses selection on selectionchange, while a genuinely new distinct selection cancels the receipt and repositions', async () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));

      let execResult = true;
      registerCleanup(
        mockClipboard({
          execCommand: () => execResult,
          isSecureContext: false,
        }),
      );

      function Harness() {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div ref={scrollRef}>
            <div data-msg-body="blk_fb_1">第一段用于回退复制测试的划词内容</div>
            <div data-msg-body="blk_fb_2">全新的第二段完全不同的划词内容</div>
            <SelectionToolbar scrollRef={scrollRef} onCite={vi.fn()} />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<Harness />));

      const node1 = container.querySelector('[data-msg-body="blk_fb_1"]')!.firstChild as Text;
      const node2 = container.querySelector('[data-msg-body="blk_fb_2"]')!.firstChild as Text;

      const collapseSelection = () => {
        vi.spyOn(window, 'getSelection').mockReturnValue({
          isCollapsed: true,
          rangeCount: 0,
          toString: () => '',
          getRangeAt: () => {
            throw new Error('no range');
          },
          removeAllRanges: vi.fn(),
        } as unknown as Selection);
      };

      // Part A: HTTP-LAN execCommand success (500ms receipt) survives browser-style collapsed selectionchange at 80ms
      setupMockSelection(node1, '第一段用于回退复制测试的划词内容', {
        left: 200,
        top: 240,
        width: 120,
        height: 20,
      });
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });

      const okCopyBtn = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      act(() => okCopyBtn.click());
      await flushMicrotasks();

      // Simulate browser collapsing selection asynchronously after <textarea> ta.select() + removeChild()
      collapseSelection();
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(120);
      });

      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();
      expect(okCopyBtn.classList.contains('is-ok')).toBe(true);
      expect(okCopyBtn.querySelector('.v3-sel-btn-label')?.textContent).toBe('已复制');
      expect(container.querySelector('.v3-sel-live-status')?.textContent).toBe('已复制选中内容');

      // Auto-hides once the 500ms receipt window completes
      act(() => {
        vi.advanceTimersByTime(420);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();

      // Part B: execCommand failure (1400ms receipt) survives collapsed selectionchange, then a new distinct selection cancels receipt & repositions
      execResult = false;
      setupMockSelection(node1, '第一段用于回退复制测试的划词内容', {
        left: 200,
        top: 240,
        width: 120,
        height: 20,
      });
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });

      const failCopyBtn = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      act(() => failCopyBtn.click());
      await flushMicrotasks();

      collapseSelection();
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(600);
      });

      const toolbarBeforeNewSel = container.querySelector<HTMLElement>('.v3-selection-toolbar')!;
      expect(toolbarBeforeNewSel).toBeTruthy();
      expect(Number.parseFloat(toolbarBeforeNewSel.style.left)).toBe(260);
      expect(failCopyBtn.classList.contains('is-fail')).toBe(true);
      expect(container.querySelector('.v3-sel-live-status')?.textContent).toBe(
        '复制失败，请检查剪贴板权限',
      );

      // Genuinely new distinct selection cancels the failure receipt and repositions cleanly
      setupMockSelection(node2, '全新的第二段完全不同的划词内容', {
        left: 500,
        top: 360,
        width: 140,
        height: 20,
      });
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(100);
      });

      const repositioned = container.querySelector<HTMLElement>('.v3-selection-toolbar')!;
      const resetCopyBtn = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      expect(repositioned).toBeTruthy();
      expect(Number.parseFloat(repositioned.style.left)).toBe(570);
      expect(Number.parseFloat(repositioned.style.top)).toBe(350);
      expect(resetCopyBtn.classList.contains('is-fail')).toBe(false);
      expect(resetCopyBtn.querySelector('.v3-sel-btn-label')?.textContent).toBe('复制');
      expect(container.querySelector('.v3-sel-live-status')?.textContent).toBe('');

      // Old 1400ms hide timer MUST have been cancelled so new selection toolbar stays open
      act(() => {
        vi.advanceTimersByTime(1500);
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeTruthy();
    });

    it('20. immediately dismisses toolbar when a higher [role="dialog"][aria-modal="true"] opens during in-flight await copyTextToClipboard() with zero leaked receipt or aria-live', async () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));

      const deferred1 = createDeferred<void>();
      const deferred2 = createDeferred<void>();
      let calls = 0;
      registerCleanup(
        mockClipboard({
          writeText: vi.fn(() => {
            calls += 1;
            return calls === 1 ? deferred1.promise : deferred2.promise;
          }),
          execCommand: () => false,
          isSecureContext: true,
        }),
      );

      function ModalDuringCopyHarness({ showModal }: { showModal: boolean }) {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <div ref={scrollRef}>
              <div data-msg-body="blk_modal_copy">正在复制时打开高层模态框边界测试内容</div>
            </div>
            <SelectionToolbar scrollRef={scrollRef} onCite={vi.fn()} />
            {showModal && (
              <div role="dialog" aria-modal="true">
                <button type="button">模态框确认按钮</button>
              </div>
            )}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<ModalDuringCopyHarness showModal={false} />));

      const textNode = container.querySelector('[data-msg-body="blk_modal_copy"]')!.firstChild as Text;
      setupMockSelection(textNode, '正在复制时打开高层模态框边界', {
        left: 220,
        top: 260,
        width: 140,
        height: 20,
      });

      const openToolbar = () => {
        act(() => {
          document.dispatchEvent(new Event('selectionchange'));
          vi.advanceTimersByTime(100);
        });
      };

      // Path A: Higher modal opens while await copyTextToClipboard() is in-flight -> settles -> dismissed with zero leaked receipt/aria-live
      openToolbar();
      const copyBtn1 = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      act(() => copyBtn1.click());

      act(() => root.render(<ModalDuringCopyHarness showModal={true} />));
      deferred1.resolve();
      await flushMicrotasks();

      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
      expect(container.querySelector('.v3-sel-live-status')).toBeNull();

      // Path B: Higher modal opens during in-flight copy AND selectionchange fires before promise resolves -> immediate dismissal even before settlement
      act(() => root.render(<ModalDuringCopyHarness showModal={false} />));
      openToolbar();
      const copyBtn2 = container.querySelectorAll<HTMLButtonElement>('.v3-sel-btn')[1]!;
      act(() => copyBtn2.click());

      act(() => root.render(<ModalDuringCopyHarness showModal={true} />));
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
      });
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
      expect(container.querySelector('.v3-sel-live-status')).toBeNull();

      deferred2.resolve();
      await flushMicrotasks();
      expect(container.querySelector('.v3-selection-toolbar')).toBeNull();
      expect(container.querySelector('.v3-sel-live-status')).toBeNull();
    });
  });

  // =========================================================================
  // 3. UserMessageActions Boundaries
  // =========================================================================
  describe('UserMessageActions Boundaries (MessageActions.tsx)', () => {
    it('8. resets confirmOpen/disabledHint/rewindError on blockId change, wires aria-expanded & aria-haspopup, applies .has-arm-label on copy fail, and renders .v3-rewind-error without inline marginTop', async () => {
      registerCleanup(mockViewport(1280, 'fine'));
      registerCleanup(mockClipboard({ execCommand: () => false, isSecureContext: false }));

      const onRewindAndEdit = vi.fn().mockRejectedValue(new Error('Failed to fetch'));
      const checkpoints = [makeCheckpoint({ turnSeq: 3, createdAt: '2026-12-28T10:00:00.000Z' })];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderUserActions = (props: { blockId: string; isRunning?: boolean }) => {
        act(() => {
          root.render(
            <UserMessageActions
              blockId={props.blockId}
              text="请帮我重构时间线回退逻辑"
              timestamp="2026-12-28T10:05:00.000Z"
              isTaskMode={true}
              taskMode="worktree"
              isRunning={props.isRunning ?? false}
              checkpoints={checkpoints}
              onRewindAndEdit={onRewindAndEdit}
            />,
          );
        });
      };

      renderUserActions({ blockId: 'u_msg_1' });

      // Copy failure applies .is-fail + .has-arm-label with micro label
      const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="复制用户消息"]')!;
      act(() => copyBtn.click());
      await flushMicrotasks();
      expect(copyBtn.classList.contains('is-fail')).toBe(true);
      expect(copyBtn.classList.contains('has-arm-label')).toBe(true);
      expect(copyBtn.querySelector('.v5-arm-micro')?.textContent).toBe('失败');

      // Rewind trigger wires aria-haspopup="dialog" and aria-expanded
      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="回退重编"]')!;
      expect(trigger.getAttribute('aria-haspopup')).toBe('dialog');
      expect(trigger.getAttribute('aria-expanded')).toBe('false');

      act(() => trigger.click());
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
      expect(document.body.querySelector('.v3-rewind-confirm-pop[role="dialog"]')).toBeTruthy();

      // Trigger rewind failure -> .v3-rewind-error[role="alert"] has NO inline style / marginTop
      const chatOnlyBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '仅回退对话',
      )!;
      act(() => chatOnlyBtn.click());
      await flushMicrotasks();

      const errEl = document.body.querySelector<HTMLElement>('.v3-rewind-error')!;
      expect(errEl).toBeTruthy();
      expect(errEl.getAttribute('role')).toBe('alert');
      expect(errEl.textContent).toContain('网络连接异常');
      expect(errEl.getAttribute('style')).toBeNull();
      expect(errEl.style.marginTop).toBe('');

      // Changing blockId resets confirmOpen AND rewindError
      renderUserActions({ blockId: 'u_msg_2' });
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.body.querySelector('.v3-rewind-confirm-pop')).toBeNull();

      // Reopening on u_msg_2 must have zero leaked error
      act(() => trigger.click());
      expect(document.body.querySelector('.v3-rewind-error')).toBeNull();

      // Disabled hint resets cleanly on blockId change
      renderUserActions({ blockId: 'u_msg_2', isRunning: true });
      act(() => trigger.click());
      expect(document.body.querySelector('.v3-rewind-disabled-tip')).toBeTruthy();

      renderUserActions({ blockId: 'u_msg_3', isRunning: true });
      expect(document.body.querySelector('.v3-rewind-disabled-tip')).toBeNull();
    });

    it('9. useBackDismiss returns false while rewind is busy/in-flight (re-arming sentinel) and returns true once settled', async () => {
      registerCleanup(mockViewport(375, 'coarse', 667));
      const pushSpy = vi.spyOn(window.history, 'pushState');
      const rewindDeferred = createDeferred<void>();
      const onRewindAndEdit = vi.fn(() => rewindDeferred.promise);
      const checkpoints = [makeCheckpoint({ turnSeq: 4, createdAt: '2026-12-28T10:00:00.000Z' })];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <UserMessageActions
            blockId="u_mobile_1"
            text="移动端回退测试"
            timestamp="2026-12-28T10:05:00.000Z"
            isTaskMode={true}
            taskMode="worktree"
            isRunning={false}
            checkpoints={checkpoints}
            onRewindAndEdit={onRewindAndEdit}
          />,
        );
      });

      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="回退重编"]')!;
      act(() => trigger.click());
      expect(document.body.querySelector('.v3-rewind-confirm-pop[role="dialog"]')).toBeTruthy();
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // Start in-flight rewind
      const chatOnlyBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '仅回退对话',
      )!;
      act(() => chatOnlyBtn.click());
      expect(onRewindAndEdit).toHaveBeenCalledTimes(1);

      // popstate while busy -> useBackDismiss returns false: dialog stays open & sentinel re-armed
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(document.body.querySelector('.v3-rewind-confirm-pop[role="dialog"]')).toBeTruthy();
      expect(pushSpy).toHaveBeenCalledTimes(2);

      // Reject rewind so dialog remains open while busy returns to false
      rewindDeferred.reject(new Error('Host offline'));
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-rewind-confirm-pop[role="dialog"]')).toBeTruthy();

      // popstate now returns true -> closes dialog without re-arming sentinel
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(document.body.querySelector('.v3-rewind-confirm-pop')).toBeNull();
      expect(pushSpy).toHaveBeenCalledTimes(2);
    });

    it('10. blocks synchronous double rewind via rewindInFlightRef and ignores busy trigger clicks so overlapping .v3-rewind-confirm-pop portals never mount', async () => {
      registerCleanup(mockViewport(1280, 'fine'));
      const rewindDeferred = createDeferred<void>();
      const onRewindAndEdit = vi.fn(() => rewindDeferred.promise);
      const checkpoints = [makeCheckpoint({ turnSeq: 5, createdAt: '2026-12-28T10:00:00.000Z' })];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderComponent = (isRunning: boolean) => {
        act(() => {
          root.render(
            <UserMessageActions
              blockId="u_busy_1"
              text="并发保护测试"
              timestamp="2026-12-28T10:05:00.000Z"
              isTaskMode={true}
              taskMode="worktree"
              isRunning={isRunning}
              checkpoints={checkpoints}
              onRewindAndEdit={onRewindAndEdit}
            />,
          );
        });
      };

      renderComponent(false);

      const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="回退重编"]')!;
      act(() => trigger.click());

      const chatBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '仅回退对话',
      )!;
      const filesBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '对话 + 文件',
      )!;

      // Synchronous double click in the same act batch -> rewindInFlightRef allows ONLY ONE call
      act(() => {
        chatBtn.click();
        filesBtn.click();
      });
      expect(onRewindAndEdit).toHaveBeenCalledTimes(1);
      expect(onRewindAndEdit).toHaveBeenCalledWith(5, false, {
        text: '并发保护测试',
        chips: undefined,
      });

      // While busy, trigger shows busy title copy and clicking it is ignored (never mounts disabled tip portal)
      expect(trigger.getAttribute('data-tip')).toBe('正在回退检查点…');
      expect(trigger.getAttribute('aria-disabled')).toBe('true');

      act(() => trigger.click());
      expect(document.body.querySelectorAll('.v3-rewind-confirm-pop')).toHaveLength(1);
      expect(document.body.querySelector('.v3-rewind-disabled-tip')).toBeNull();
      expect(document.body.querySelector('.v3-rewind-confirm-pop[role="dialog"]')).toBeTruthy();

      // Finish rewind cleanly
      rewindDeferred.resolve();
      await flushMicrotasks();
      expect(document.body.querySelector('.v3-rewind-confirm-pop')).toBeNull();

      // Non-busy disabled state (isRunning=true): mutually exclusive disabled tip portal
      renderComponent(true);
      expect(trigger.getAttribute('data-tip')).toBe('任务运行中，请先中断后再回退');
      act(() => trigger.click());
      expect(document.body.querySelectorAll('.v3-rewind-confirm-pop')).toHaveLength(1);
      expect(document.body.querySelector('.v3-rewind-disabled-tip[role="status"]')).toBeTruthy();
      expect(document.body.querySelector('.v3-rewind-confirm-pop[role="dialog"]')).toBeNull();
    });
  });

  // =========================================================================
  // 4. AssistantMessageActions Boundaries
  // =========================================================================
  describe('AssistantMessageActions Boundaries (MessageActions.tsx)', () => {
    it('11. blocks synchronous double fork via forkInFlightRef, keeps .open + .has-fork-error on non-latest messages during forking/error, and dismisses forkError via close button', async () => {
      registerCleanup(mockViewport(1280, 'fine'));
      registerCleanup(mockClipboard({ execCommand: () => false, isSecureContext: false }));

      const forkDeferred = createDeferred<void>();
      const onForkFromEvent = vi.fn(() => forkDeferred.promise);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <AssistantMessageActions
            blockId="a_msg_1"
            text="这是一条非最新助手回复"
            isLatest={false}
            isTaskMode={true}
            isMobileTouch={false}
            onScrollToTop={vi.fn()}
            onForkFromEvent={onForkFromEvent}
          />,
        );
      });

      const rootEl = container.querySelector<HTMLElement>('.v3-msg-actions.assistant')!;
      expect(rootEl.classList.contains('always-visible')).toBe(false);
      expect(rootEl.classList.contains('open')).toBe(false);
      expect(rootEl.classList.contains('has-fork-error')).toBe(false);

      // Copy fail adds .has-arm-label on assistant copy button as well
      const copyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="复制本条回复"]')!;
      act(() => copyBtn.click());
      await flushMicrotasks();
      expect(copyBtn.classList.contains('is-fail')).toBe(true);
      expect(copyBtn.classList.contains('has-arm-label')).toBe(true);

      // Synchronous double click on Fork -> forkInFlightRef allows ONLY ONE invocation
      const forkBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="从此条回复分叉出独立 Worktree 新会话"]',
      )!;
      act(() => {
        forkBtn.click();
        forkBtn.click();
      });
      expect(onForkFromEvent).toHaveBeenCalledTimes(1);
      expect(onForkFromEvent).toHaveBeenCalledWith('a_msg_1');
      expect(rootEl.classList.contains('open')).toBe(true);

      // Reject fork -> non-latest message keeps .open + adds .has-fork-error + renders alert with close button
      forkDeferred.reject(new Error('Failed to fetch'));
      await flushMicrotasks();

      expect(rootEl.classList.contains('open')).toBe(true);
      expect(rootEl.classList.contains('has-fork-error')).toBe(true);
      const errBanner = container.querySelector<HTMLElement>('.v3-msg-fork-error[role="alert"]')!;
      expect(errBanner).toBeTruthy();
      expect(errBanner.textContent).toContain('网络连接异常');

      // Dismiss via explicit close button
      const closeBtn = errBanner.querySelector<HTMLButtonElement>('button[aria-label="关闭分叉错误提示"]')!;
      expect(closeBtn).toBeTruthy();
      act(() => closeBtn.click());

      expect(container.querySelector('.v3-msg-fork-error')).toBeNull();
      expect(rootEl.classList.contains('has-fork-error')).toBe(false);
      expect(rootEl.classList.contains('open')).toBe(false);
    });

    it('12. closes mobileMoreOpen on outside pointerdown & topmost IME-guarded Escape (restoring focus) and auto-disarms forkConfirm so hasActiveConfirmArm() never leaks', () => {
      registerCleanup(mockViewport(375, 'coarse', 667));
      let rafSeq = 0;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return ++rafSeq;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      function MobileActionsHarness({ showModal }: { showModal?: boolean }) {
        return (
          <div>
            <div data-testid="outside-area">外部区域</div>
            <AssistantMessageActions
              blockId="a_mob_1"
              text="移动端更多操作测试"
              isLatest={false}
              isTaskMode={true}
              isMobileTouch={true}
              onScrollToTop={vi.fn()}
              onForkFromEvent={vi.fn(async () => {})}
            />
            {showModal && (
              <div role="dialog" aria-modal="true">
                <button type="button">弹窗</button>
              </div>
            )}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<MobileActionsHarness />));

      const moreTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多回复操作"]')!;
      const rootEl = container.querySelector<HTMLElement>('.v3-msg-actions.assistant')!;

      // Open mobile more -> .open applied & Fork becomes visible
      act(() => moreTrigger.click());
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('true');
      expect(rootEl.classList.contains('open')).toBe(true);

      const getForkBtn = () =>
        container.querySelector<HTMLButtonElement>(
          'button[aria-label="从此条回复分叉出独立 Worktree 新会话"]',
        );
      expect(getForkBtn()).toBeTruthy();

      // Arm fork on coarse pointer -> global hasActiveConfirmArm() === true
      act(() => getForkBtn()!.click());
      expect(hasActiveConfirmArm()).toBe(true);

      // Outside pointerdown closes mobileMoreOpen AND auto-disarms forkConfirm (zero global leak!)
      const outside = container.querySelector<HTMLElement>('[data-testid="outside-area"]')!;
      act(() => {
        dispatchPointerDown(outside, 'touch');
      });
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('false');
      expect(getForkBtn()).toBeNull();
      expect(hasActiveConfirmArm()).toBe(false);

      // Reopen mobile more, arm fork again -> 1st Escape disarms forkConfirm while keeping mobileMoreOpen open
      act(() => moreTrigger.click());
      act(() => getForkBtn()!.click());
      expect(hasActiveConfirmArm()).toBe(true);

      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('true');

      // IME Escape (isComposing / 229) does NOT close mobileMoreOpen
      act(() => {
        dispatchKeyDown(window, 'Escape', { isComposing: true });
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('true');

      // Higher modal suppresses mobileMoreOpen Escape
      act(() => root.render(<MobileActionsHarness showModal={true} />));
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('true');

      // Topmost Escape closes mobileMoreOpen and restores focus to moreTrigger
      act(() => root.render(<MobileActionsHarness showModal={false} />));
      getForkBtn()!.focus();
      expect(document.activeElement).toBe(getForkBtn());
      act(() => {
        const ev = dispatchKeyDown(window, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(moreTrigger);
    });

    it('13. resets mobileMoreOpen, forkError, and forkConfirm when blockId changes', async () => {
      registerCleanup(mockViewport(375, 'coarse', 667));
      const onForkFromEvent = vi.fn().mockRejectedValue(new Error('Host offline'));

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const renderBlock = (blockId: string) => {
        act(() => {
          root.render(
            <AssistantMessageActions
              blockId={blockId}
              text="切换消息 ID 状态重置测试"
              isLatest={false}
              isTaskMode={true}
              isMobileTouch={true}
              onScrollToTop={vi.fn()}
              onForkFromEvent={onForkFromEvent}
            />,
          );
        });
      };

      renderBlock('a_blk_1');
      const moreTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="更多回复操作"]')!;
      act(() => moreTrigger.click());
      const forkBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="从此条回复分叉出独立 Worktree 新会话"]',
      )!;
      // Tap twice on coarse pointer to trigger fork -> reject -> forkError visible
      act(() => forkBtn.click());
      act(() => forkBtn.click());
      await flushMicrotasks();
      expect(container.querySelector('.v3-msg-fork-error')).toBeTruthy();

      // Re-arm fork so all 3 states (mobileMoreOpen, forkError, forkConfirm) are active simultaneously
      act(() => forkBtn.click());
      expect(hasActiveConfirmArm()).toBe(true);
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('true');

      // Switching blockId resets all three cleanly
      renderBlock('a_blk_2');
      const rootEl = container.querySelector<HTMLElement>('.v3-msg-actions.assistant')!;
      expect(moreTrigger.getAttribute('aria-expanded')).toBe('false');
      expect(container.querySelector('.v3-msg-fork-error')).toBeNull();
      expect(hasActiveConfirmArm()).toBe(false);
      expect(rootEl.classList.contains('open')).toBe(false);
      expect(rootEl.classList.contains('has-fork-error')).toBe(false);
    });
  });

  // =========================================================================
  // 5. MessageRail Boundaries
  // =========================================================================
  describe('MessageRail Boundaries (MessageRail.tsx)', () => {
    const sampleItems: MessageRailItem[] = [
      { id: 'u1', preview: '第一轮问题', replyPreview: '第一轮回复', index: 0, timeLabel: '10:01' },
      { id: 'u2', preview: '第二轮问题', replyPreview: '第二轮回复', index: 1, timeLabel: '10:02' },
      { id: 'u3', preview: '第三轮问题', replyPreview: '第三轮回复', index: 2, timeLabel: '10:03' },
      { id: 'u4', preview: '第四轮问题', replyPreview: '第四轮回复', index: 3, timeLabel: '10:04' },
    ];

    it('14. enforces single-tab-stop WAI-ARIA roving tabIndex and IME 229-guarded ArrowDown/ArrowUp/Home/End navigation', () => {
      registerCleanup(mockViewport(1280, 'fine'));

      function RailHarness() {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <div ref={scrollRef} />
            <MessageRail items={sampleItems} scrollRef={scrollRef} onJumpToBlock={vi.fn()} />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<RailHarness />));

      const getTicks = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-msg-rail-tick'));
      const expectSingleTabStop = (activeIdx: number) => {
        const ticks = getTicks();
        expect(ticks).toHaveLength(4);
        ticks.forEach((btn, idx) => {
          expect(btn.tabIndex, `tick ${idx} tabIndex`).toBe(idx === activeIdx ? 0 : -1);
        });
      };

      expectSingleTabStop(0);

      act(() => getTicks()[0]!.focus());
      expect(document.activeElement).toBe(getTicks()[0]);

      // IME keyCode 229 & isComposing MUST be ignored
      act(() => {
        dispatchKeyDown(getTicks()[0]!, 'ArrowDown', { keyCode: 229 });
        dispatchKeyDown(getTicks()[0]!, 'End', { isComposing: true });
      });
      expect(document.activeElement).toBe(getTicks()[0]);
      expectSingleTabStop(0);

      // ArrowDown -> index 1
      act(() => {
        dispatchKeyDown(getTicks()[0]!, 'ArrowDown');
      });
      expect(document.activeElement).toBe(getTicks()[1]);
      expectSingleTabStop(1);

      // End -> index 3
      act(() => {
        dispatchKeyDown(getTicks()[1]!, 'End');
      });
      expect(document.activeElement).toBe(getTicks()[3]);
      expectSingleTabStop(3);

      // ArrowUp -> index 2
      act(() => {
        dispatchKeyDown(getTicks()[3]!, 'ArrowUp');
      });
      expect(document.activeElement).toBe(getTicks()[2]);
      expectSingleTabStop(2);

      // Home -> index 0
      act(() => {
        dispatchKeyDown(getTicks()[2]!, 'Home');
      });
      expect(document.activeElement).toBe(getTicks()[0]);
      expectSingleTabStop(0);
    });

    it('15. wires tooltip id <-> aria-describedby on focus and dismisses via WCAG 1.4.13 Escape WITHOUT moving focus while yielding to ConfirmArm & modals', () => {
      registerCleanup(mockViewport(1280, 'fine'));

      function RailTooltipHarness({
        showModal,
        showRewindPop,
      }: {
        showModal?: boolean;
        showRewindPop?: boolean;
      }) {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <ConfirmArmProbe />
            <div ref={scrollRef} />
            <MessageRail items={sampleItems} scrollRef={scrollRef} onJumpToBlock={vi.fn()} />
            {showModal && (
              <div role="dialog" aria-modal="true">
                <button type="button">模态框</button>
              </div>
            )}
            {showRewindPop && <div className="v3-rewind-confirm-pop">回退弹窗</div>}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => root.render(<RailTooltipHarness />));

      const ticks = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-msg-rail-tick'));
      const secondTick = ticks[1]!;

      act(() => secondTick.focus());
      expect(document.activeElement).toBe(secondTick);

      const tooltip = container.querySelector<HTMLElement>('.v3-rail-hover-card[role="tooltip"]')!;
      expect(tooltip).toBeTruthy();
      expect(tooltip.id).toBeTruthy();
      expect(secondTick.getAttribute('aria-describedby')).toBe(tooltip.id);
      expect(ticks[0]!.getAttribute('aria-describedby')).toBeNull();

      // Yields to IME Escape
      act(() => {
        dispatchKeyDown(secondTick, 'Escape', { isComposing: true });
        dispatchKeyDown(secondTick, 'Escape', { keyCode: 229 });
      });
      expect(container.querySelector('.v3-rail-hover-card')).toBeTruthy();

      // Yields to active ConfirmArm (first Escape disarms ConfirmArm, tooltip remains)
      const armBtn = container.querySelector<HTMLButtonElement>('[data-testid="confirm-arm-probe"]')!;
      act(() => armBtn.click());
      expect(hasActiveConfirmArm()).toBe(true);
      act(() => secondTick.focus());
      act(() => {
        dispatchKeyDown(secondTick, 'Escape');
      });
      expect(hasActiveConfirmArm()).toBe(false);
      expect(container.querySelector('.v3-rail-hover-card')).toBeTruthy();

      // Yields to visible .v3-rewind-confirm-pop and aria-modal="true" modal
      act(() => root.render(<RailTooltipHarness showRewindPop={true} />));
      act(() => {
        dispatchKeyDown(secondTick, 'Escape');
      });
      expect(container.querySelector('.v3-rail-hover-card')).toBeTruthy();

      act(() => root.render(<RailTooltipHarness showModal={true} showRewindPop={false} />));
      act(() => {
        dispatchKeyDown(secondTick, 'Escape');
      });
      expect(container.querySelector('.v3-rail-hover-card')).toBeTruthy();

      // Topmost WCAG 1.4.13 Escape dismisses tooltip WITHOUT moving focus off secondTick
      act(() => root.render(<RailTooltipHarness showModal={false} showRewindPop={false} />));
      act(() => {
        const ev = dispatchKeyDown(secondTick, 'Escape');
        expect(ev.defaultPrevented).toBe(true);
      });
      expect(container.querySelector('.v3-rail-hover-card')).toBeNull();
      expect(secondTick.getAttribute('aria-describedby')).toBeNull();
      expect(document.activeElement).toBe(secondTick);
    });

    it('16. reconciles stale activeId/rovingId/hovered on thread switch or < 2 items and works safely when CSS.escape is undefined', () => {
      registerCleanup(mockViewport(1280, 'fine'));

      // Remove CSS.escape (and CSS) to verify fallback attr escaping works safely
      const origCssDesc = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
      Object.defineProperty(globalThis, 'CSS', { configurable: true, value: undefined });
      registerCleanup(() => {
        if (origCssDesc) {
          Object.defineProperty(globalThis, 'CSS', origCssDesc);
        } else {
          delete (globalThis as { CSS?: unknown }).CSS;
        }
      });

      // Mock IntersectionObserver to drive activeId deterministically
      const origIO = globalThis.IntersectionObserver;
      let latestCb: IntersectionObserverCallback | null = null;
      let observedEls: Element[] = [];
      class MockIO {
        constructor(cb: IntersectionObserverCallback) {
          latestCb = cb;
          observedEls = [];
        }
        observe(el: Element) {
          observedEls.push(el);
        }
        unobserve() {}
        disconnect() {}
      }
      globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
      registerCleanup(() => {
        globalThis.IntersectionObserver = origIO;
      });

      function ReconcileHarness({ items }: { items: MessageRailItem[] }) {
        const scrollRef = useRef<HTMLDivElement | null>(null);
        return (
          <div>
            <div ref={scrollRef}>
              {items.map((it) => (
                <div key={it.id} data-block-id={it.id}>
                  {it.preview}
                </div>
              ))}
            </div>
            <MessageRail items={items} scrollRef={scrollRef} onJumpToBlock={vi.fn()} />
          </div>
        );
      }

      const threadA: MessageRailItem[] = [
        { id: 'msg-"1"\\a', preview: '线程A 首条', index: 0 },
        { id: 'msg-"2"\\b', preview: '线程A 第二条', index: 1 },
        { id: 'msg-"3"\\c', preview: '线程A 第三条', index: 2 },
      ];

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      expect(() => {
        act(() => root.render(<ReconcileHarness items={threadA} />));
      }).not.toThrow();
      expect(observedEls).toHaveLength(3);

      // Mark item #2 active via IntersectionObserver and focus item #3 for roving + hovered tooltip
      act(() => {
        latestCb?.(
          [{ target: observedEls[1]!, isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      const ticksA = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-msg-rail-tick'));
      expect(ticksA[1]!.getAttribute('aria-current')).toBe('location');

      act(() => ticksA[2]!.focus());
      expect(ticksA[2]!.tabIndex).toBe(0);
      expect(container.querySelector('.v3-rail-hover-user')?.textContent).toBe('线程A 第三条');

      // Live streaming update on same ID refreshes hovered preview without clearing
      const threadAStreamed: MessageRailItem[] = [
        threadA[0]!,
        threadA[1]!,
        { ...threadA[2]!, preview: '线程A 第三条（已更新）' },
      ];
      act(() => root.render(<ReconcileHarness items={threadAStreamed} />));
      expect(container.querySelector('.v3-rail-hover-user')?.textContent).toBe('线程A 第三条（已更新）');

      // Thread switch to completely new IDs clears stale activeId, rovingId & hovered
      const threadB: MessageRailItem[] = [
        { id: 'b_1', preview: '线程B 首条', index: 0 },
        { id: 'b_2', preview: '线程B 第二条', index: 1 },
      ];
      act(() => root.render(<ReconcileHarness items={threadB} />));
      const ticksB = Array.from(container.querySelectorAll<HTMLButtonElement>('.v3-msg-rail-tick'));
      expect(ticksB).toHaveLength(2);
      expect(ticksB[0]!.tabIndex).toBe(0);
      expect(ticksB[1]!.tabIndex).toBe(-1);
      expect(ticksB.some((t) => t.getAttribute('aria-current') === 'location')).toBe(false);
      expect(container.querySelector('.v3-rail-hover-card')).toBeNull();

      // Set active/hovered on b_2, then shrink to < 2 items and grow back -> all 3 states cleared
      act(() => {
        latestCb?.(
          [{ target: observedEls[1]!, isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      act(() => ticksB[1]!.focus());
      expect(container.querySelector('.v3-rail-hover-card')).toBeTruthy();

      act(() => root.render(<ReconcileHarness items={[threadB[0]!]} />));
      expect(container.querySelector('.v3-msg-rail')).toBeNull();

      act(() => root.render(<ReconcileHarness items={threadB} />));
      const ticksBRebuilt = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.v3-msg-rail-tick'),
      );
      expect(ticksBRebuilt[0]!.tabIndex).toBe(0);
      expect(ticksBRebuilt[1]!.tabIndex).toBe(-1);
      expect(ticksBRebuilt[1]!.getAttribute('aria-current')).toBeNull();
      expect(container.querySelector('.v3-rail-hover-card')).toBeNull();
    });
  });

  // =========================================================================
  // 6. CSS Static Invariants (theme.css Round 16 + Protected Legacy Hygiene)
  // =========================================================================
  describe('CSS Static Invariants — Round 16 Block & Protected Legacy Rules (theme.css)', () => {
    const themeCss = fs
      .readFileSync(path.resolve(__dirname, '../../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('17. places Round 16 strictly after Round 15 and before prefers-reduced-motion, uses commuted media queries, zero forbidden color literals, Monochrome (0,5,0) 4px !important override, and desktop .has-fork-error wrap relaxation', () => {
      const r15Start = themeCss.indexOf('/* Round 15: SettingsModal, SettingsPage & PWA Install Guide');
      const r16Start = themeCss.indexOf(
        '/* ─── Round 16: Timeline FindBar, SelectionToolbar, MessageActions & MessageRail ─── */',
      );
      const reducedMotionStart = themeCss.lastIndexOf('@media (prefers-reduced-motion: reduce)');

      expect(r15Start).toBeGreaterThan(-1);
      expect(r16Start).toBeGreaterThan(r15Start);
      expect(reducedMotionStart).toBeGreaterThan(r16Start);

      const r16Block = themeCss.slice(r16Start, reducedMotionStart);

      // Uses commuted media queries so legacy @media (hover: none), (pointer: coarse) and @media (max-width: 640px) selectors remain untouched
      expect(r16Block).toContain('@media (pointer: coarse), (hover: none)');
      expect(r16Block).toContain('@media (max-width: 640px) and (pointer: coarse), (max-width: 480px)');
      expect(r16Block).not.toContain('@media (hover: none), (pointer: coarse)');
      expect(r16Block).not.toMatch(/@media\s*\(max-width:\s*640px\)\s*\{/);

      // Zero forbidden legacy color literals & zero raw hex colors inside Round 16 block
      expect(r16Block).not.toMatch(/#a855f7|#c084fc|#7c3aed|rgba\(\s*22\s*,\s*163\s*,\s*74/i);
      expect(r16Block).not.toMatch(/#[0-9a-f]{3,8}\b/i);

      // 6-Theme WCAG AA contrast rules (Light + Dark + Dark Monochrome active)
      expect(r16Block).toMatch(
        /:root\[data-theme='light'\] \.v3-find-count\.is-no-match[\s\S]*?color:\s*color-mix\(in srgb,\s*var\(--red\)\s*82%,\s*var\(--ink\)\);/,
      );
      expect(r16Block).toMatch(
        /:root:not\(\[data-theme='light'\]\)\[data-theme-preset='monochrome'\] \.v3-msg-act-btn\.v5-icon-act\.active\s*\{\s*color:\s*var\(--accent\);/,
      );

      // Monochrome coarse-pointer 4px !important override with (0,5,0) specificity
      expect(r16Block).toMatch(
        /\[data-theme-preset='monochrome'\] \.v3-msg-actions\.v5-icon-actions \.v3-msg-act-btn\.v5-icon-act\s*\{\s*border-radius:\s*4px !important;\s*\}/,
      );

      // Desktop .has-fork-error wrap relaxation (both base and @media (hover: hover))
      expect(r16Block).toMatch(
        /\.v3-msg-actions\.v5-icon-actions\.has-fork-error,\s*\.v3-msg-actions\.v5-icon-actions:has\(\.v3-msg-fork-error\)\s*\{[^}]*flex-wrap:\s*wrap;/s,
      );
      const hoverBodies = extractBalancedMediaBodies(r16Block, /@media\s*\(hover:\s*hover\)\s*\{/).join('\n');
      expect(hoverBodies).toMatch(
        /\.v3-msg-actions\.assistant:not\(\.always-visible\)\.has-fork-error,\s*\.v3-msg-actions\.assistant:not\(\.always-visible\):has\(\.v3-msg-fork-error\)\s*\{[^}]*height:\s*auto;[^}]*min-height:\s*22px;[^}]*flex-wrap:\s*wrap;/s,
      );
    });

    it('18. verifies Round 16 coarse-pointer 40-44px targets, sticky-hover background shields, narrow mobile clamps, and intact protected legacy blocks', () => {
      const r16Start = themeCss.indexOf(
        '/* ─── Round 16: Timeline FindBar, SelectionToolbar, MessageActions & MessageRail ─── */',
      );
      const reducedMotionStart = themeCss.lastIndexOf('@media (prefers-reduced-motion: reduce)');
      const r16Block = themeCss.slice(r16Start, reducedMotionStart);

      const coarseBody = extractBalancedMediaBodies(
        r16Block,
        /@media\s*\(pointer:\s*coarse\),\s*\(hover:\s*none\)\s*\{/,
      ).join('\n');
      expect(coarseBody.length).toBeGreaterThan(0);

      // 40-44px coarse touch targets
      expect(coarseBody).toMatch(
        /\.v3-selection-toolbar \.v3-sel-btn\s*\{[^}]*min-width:\s*44px !important;[^}]*min-height:\s*44px !important;[^}]*height:\s*44px !important;/s,
      );
      expect(coarseBody).toMatch(
        /\.v3-find-bar \.v3-find-input\s*\{[^}]*min-height:\s*40px !important;[^}]*height:\s*40px !important;/s,
      );
      expect(coarseBody).toMatch(
        /\.v3-find-bar \.cc-mini-btn\s*\{[^}]*min-width:\s*40px !important;[^}]*min-height:\s*40px !important;[^}]*height:\s*40px !important;/s,
      );
      expect(coarseBody).toMatch(
        /\.v3-msg-actions\.v5-icon-actions \.v3-msg-act-btn\.v5-icon-act\s*\{[^}]*width:\s*40px !important;[^}]*height:\s*40px !important;[^}]*min-width:\s*40px !important;[^}]*min-height:\s*40px !important;/s,
      );
      expect(coarseBody).toMatch(
        /\.v3-rewind-confirm-btns \.cc-mini-btn\s*\{[^}]*min-height:\s*40px !important;/s,
      );
      expect(coarseBody).toMatch(
        /\.v3-msg-fork-error-close::after\s*\{[^}]*inset:\s*-6px;/s,
      );

      // High-specificity sticky-hover background shields
      expect(coarseBody).toMatch(
        /\.v3-msg-actions\.v5-icon-actions \.v3-msg-act-btn\.v3-inline-confirm-danger:hover\s*\{\s*background:\s*var\(--redwash\) !important;\s*\}/,
      );
      expect(coarseBody).toMatch(
        /\.v3-msg-actions\.v5-icon-actions \.v3-msg-act-btn\.v5-icon-act\.active:hover\s*\{\s*background:\s*var\(--accent-soft\) !important;\s*\}/,
      );

      // Narrow mobile clamp rules (320px/375px safe-area & portal clamping)
      const narrowBody = extractBalancedMediaBodies(
        r16Block,
        /@media\s*\(max-width:\s*640px\)\s*and\s*\(pointer:\s*coarse\),\s*\(max-width:\s*480px\)\s*\{/,
      ).join('\n');
      expect(narrowBody).toMatch(/\.v3-find-bar\s*\{[^}]*env\(safe-area-inset-left/s);
      expect(narrowBody).toMatch(/\.v3-selection-toolbar\s*\{[^}]*max-width:\s*calc\(100vw - 16px\);/s);
      expect(narrowBody).toMatch(
        /\.v3-rewind-confirm-pop\.is-fixed-portal\s*\{[^}]*width:\s*min\(280px,\s*calc\(100vw - 20px\)\) !important;/s,
      );
      expect(narrowBody).toMatch(/\.v3-msg-fork-error\s*\{[^}]*flex:\s*1 1 100%;/s);

      // Protected legacy blocks remain completely intact
      expect(themeCss).toMatch(
        /::highlight\(cc-find-current\)\s*\{[^}]*background-color:\s*#fbbf24;[^}]*color:\s*#09090b;/s,
      );
      const legacyMax640Bodies = extractBalancedMediaBodies(
        themeCss,
        /@media\s*\(max-width:\s*640px\)\s*\{/,
      ).join('\n');
      expect(legacyMax640Bodies).toMatch(/\.v3-find-input\s*\{[^}]*height:\s*36px !important;/s);

      const legacyCoarseBodies = extractBalancedMediaBodies(
        themeCss,
        /@media\s*\(hover:\s*none\),\s*\(pointer:\s*coarse\)\s*\{/,
      ).join('\n');
      expect(legacyCoarseBodies).toMatch(/\.v3-find-input\s*\{[^}]*height:\s*36px !important;/s);
      expect(legacyCoarseBodies).toMatch(
        /\.v3-msg-act-btn:hover[\s\S]*?\{\s*background:\s*transparent !important;\s*\}/,
      );
    });
  });
});
