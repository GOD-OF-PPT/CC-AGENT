// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConfirmArm } from '../../components/ui/ConfirmArm';
import {
  learningsApi,
  type FeedbackReportItem,
  type FeedbackSummaryCounts,
} from '../../lib/api';
import { FeedbackFloatingButton } from './FeedbackFloatingButton';
import { FeedbackModal, type FeedbackModalProps } from './FeedbackModal';
import {
  captureDisplayScreenshot,
  processFeedbackImageFiles,
} from './feedbackImageUtils';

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

function mockViewport(
  width: number,
  pointer: 'fine' | 'coarse',
  height = 844,
): () => void {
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

function makePointerEvent(
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  opts: { clientY?: number; pointerId?: number; pointerType?: 'mouse' | 'touch' | 'pen'; button?: number } = {},
): Event {
  const ev =
    type === 'lostpointercapture'
      ? new Event(type, { bubbles: true, cancelable: true })
      : new MouseEvent(type, {
          clientY: opts.clientY ?? 0,
          button: opts.button ?? 0,
          bubbles: true,
          cancelable: true,
        });
  Object.defineProperty(ev, 'pointerId', { value: opts.pointerId ?? 1 });
  Object.defineProperty(ev, 'pointerType', { value: opts.pointerType ?? 'mouse' });
  return ev;
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function makePngFile(name = 'shot.png', byteLength = 16): File {
  const bytes = new Uint8Array(byteLength);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const f = new File([bytes], name, { type: 'image/png' });
  Object.defineProperty(f, 'arrayBuffer', {
    configurable: true,
    value: () => Promise.resolve(bytes.buffer),
  });
  return f;
}

function makeFeedbackItem(overrides: Partial<FeedbackReportItem> = {}): FeedbackReportItem {
  const now = new Date().toISOString();
  return {
    id: 'fb_b_1',
    projectId: 'prj_cc',
    hostId: 'hst_1',
    kind: 'bug',
    executionMode: 'self_optimize_pipeline',
    message: '窄屏弹窗按钮间距需要优化',
    attachments: [],
    context: { view: 'workbench', viewportWidth: 375, viewportHeight: 667 },
    status: 'review_ready',
    deliveryNote: '已生成待确认合入提案',
    findingId: 'pof_1',
    optimizationRunId: 'por_1',
    residentTaskId: null,
    residentSessionId: null,
    residentQueueItemId: null,
    pipelineStage: 'settled',
    stages: [
      { role: 'scanner', status: 'passed', round: 0 },
      { role: 'architect', status: 'passed', round: 0 },
      { role: 'implementer', status: 'passed', round: 0 },
      { role: 'reviewer', status: 'passed', round: 0 },
      { role: 'tester', status: 'passed', round: 0 },
      { role: 'evolver', status: 'passed', round: 0 },
    ],
    resolutionSummary: '已完成修复并全部门禁通过',
    touchedFiles: ['apps/web/src/features/feedback/FeedbackModal.tsx'],
    additions: 14,
    deletions: 4,
    mergedCommitSha: null,
    lastError: null,
    actor: 'admin',
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<FeedbackSummaryCounts> = {}): FeedbackSummaryCounts {
  return {
    total: 0,
    queued: 0,
    running: 0,
    reviewReady: 0,
    completed: 0,
    failed: 0,
    discarded: 0,
    latestUpdatedAt: null,
    ...overrides,
  };
}

function makeModalProps(overrides: Partial<FeedbackModalProps> = {}): FeedbackModalProps {
  return {
    open: true,
    initialTab: 'submit',
    feedbacks: [],
    summary: makeSummary(),
    loadingList: false,
    listError: null,
    contextSnapshot: {
      view: 'workbench',
      viewportWidth: 1280,
      viewportHeight: 844,
      themePreset: 'classic',
      themeMode: 'dark',
    },
    onClose: vi.fn(),
    onRefreshList: vi.fn().mockResolvedValue(undefined),
    onFeedbackChanged: vi.fn(),
    onOpenSelfOptimizeConsole: vi.fn(),
    onOpenTask: vi.fn(),
    onToast: vi.fn(),
    ...overrides,
  };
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

describe('Round 14 FeedbackFloatingButton, FeedbackModal & feedbackImageUtils Boundaries', () => {
  let restoreViewport: (() => void) | null = null;
  const activeRoots: Root[] = [];

  const mountRoot = (el: HTMLElement): Root => {
    const r = createRoot(el);
    activeRoots.push(r);
    return r;
  };

  beforeEach(() => {
    restoreViewport = mockViewport(1280, 'fine', 844);
    localStorage.clear();
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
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
    localStorage.clear();
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
  });

  /* ---------------------------------------------------------------------- */
  /* 1. feedbackImageUtils.ts boundaries (WS1 + N4)                          */
  /* ---------------------------------------------------------------------- */
  describe('1. feedbackImageUtils.ts boundaries (WS1 + N4)', () => {
    it('isolates failed file.arrayBuffer() per file so valid sibling images succeed and rejected files produce localized errors', async () => {
      const validFirst = makePngFile('first-ok.png', 24);
      const unreadableFile = new File([new Uint8Array([1, 2, 3])], 'icloud-missing.png', {
        type: 'image/png',
      });
      Object.defineProperty(unreadableFile, 'arrayBuffer', {
        configurable: true,
        value: () => Promise.reject(new DOMException('File not readable', 'NotReadableError')),
      });
      const unsupportedFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
      const validSecond = makePngFile('second-ok.png', 32);

      const result = await processFeedbackImageFiles(
        [validFirst, unreadableFile, unsupportedFile, validSecond],
        [],
      );

      expect(result.added).toHaveLength(2);
      expect(result.added.map((s) => s.name)).toEqual(['first-ok.png', 'second-ok.png']);
      expect(result.errors).toHaveLength(2);
      expect(result.errors[0]).toContain('icloud-missing.png');
      expect(result.errors[0]).toContain('读取失败');
      expect(result.errors[1]).toContain('notes.txt');
      expect(result.errors[1]).toContain('格式不受支持');
    });

    it('captureDisplayScreenshot wires video handlers before srcObject, rejects 0x0 frames honestly, and cleans up video/canvas/tracks in finally', async () => {
      vi.useFakeTimers();
      const origMediaDevicesDesc = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      const origCreateElement = document.createElement.bind(document);

      const runCaptureScenario = async (dims: { width: number; height: number }) => {
        const stopSpy = vi.fn();
        const fakeTrack = { stop: stopSpy } as unknown as MediaStreamTrack;
        const fakeStream = {
          getVideoTracks: () => [fakeTrack],
          getTracks: () => [fakeTrack],
        } as unknown as MediaStream;

        Object.defineProperty(navigator, 'mediaDevices', {
          configurable: true,
          value: {
            getDisplayMedia: vi.fn().mockResolvedValue(fakeStream),
          },
        });

        let handlersReadyAtSrcObjectAssign = false;
        const srcObjectAssignments: Array<MediaStream | null> = [];
        let createdVideo: HTMLVideoElement | null = null;
        let createdCanvas: HTMLCanvasElement | null = null;
        const pauseSpy = vi.fn();
        const drawImageSpy = vi.fn();

        const createSpy = vi
          .spyOn(document, 'createElement')
          .mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
            const el = origCreateElement(tagName, options);
            if (tagName.toLowerCase() === 'video') {
              const video = el as HTMLVideoElement;
              createdVideo = video;
              let currentSrc: MediaStream | null = null;
              Object.defineProperty(video, 'srcObject', {
                configurable: true,
                get: () => currentSrc,
                set: (val: MediaStream | null) => {
                  srcObjectAssignments.push(val);
                  if (val !== null) {
                    handlersReadyAtSrcObjectAssign =
                      typeof video.onloadedmetadata === 'function' &&
                      typeof video.onerror === 'function';
                    // Trigger loadedmetadata synchronously on assignment to prove pre-wiring!
                    video.onloadedmetadata?.(new Event('loadedmetadata'));
                  }
                  currentSrc = val;
                },
              });
              Object.defineProperty(video, 'videoWidth', {
                configurable: true,
                get: () => dims.width,
              });
              Object.defineProperty(video, 'videoHeight', {
                configurable: true,
                get: () => dims.height,
              });
              video.pause = pauseSpy;
              video.play = vi.fn().mockResolvedValue(undefined);
            } else if (tagName.toLowerCase() === 'canvas') {
              const canvas = el as HTMLCanvasElement;
              createdCanvas = canvas;
              canvas.getContext = vi.fn(() => ({
                drawImage: drawImageSpy,
              })) as unknown as HTMLCanvasElement['getContext'];
              canvas.toDataURL = vi.fn(() => 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4');
            }
            return el;
          }) as typeof document.createElement);

        const onBeforeGrab = vi.fn();
        const onAfterGrab = vi.fn();

        try {
          const capturePromise = captureDisplayScreenshot({ onBeforeGrab, onAfterGrab });
          // Attach catch handler immediately so fake-timer rejection never triggers unhandledRejection
          const settledPromise = capturePromise.then(
            (val) => ({ ok: true as const, val }),
            (err) => ({ ok: false as const, err }),
          );
          await vi.advanceTimersByTimeAsync(250);
          const settled = await settledPromise;
          return {
            settled,
            handlersReadyAtSrcObjectAssign,
            srcObjectAssignments,
            createdVideo: createdVideo as HTMLVideoElement | null,
            createdCanvas: createdCanvas as HTMLCanvasElement | null,
            pauseSpy,
            stopSpy,
            drawImageSpy,
            onBeforeGrab,
            onAfterGrab,
          };
        } finally {
          createSpy.mockRestore();
        }
      };

      try {
        // Case A: 0x0 video frame rejects honestly with localized message + full cleanup
        const zeroRes = await runCaptureScenario({ width: 0, height: 0 });
        expect(zeroRes.handlersReadyAtSrcObjectAssign).toBe(true);
        expect(zeroRes.settled.ok).toBe(false);
        if (!zeroRes.settled.ok) {
          expect(String((zeroRes.settled.err as Error).message)).toContain('画面尺寸为空');
        }
        expect(zeroRes.srcObjectAssignments).toHaveLength(2);
        expect(zeroRes.srcObjectAssignments[1]).toBeNull();
        expect(zeroRes.createdVideo?.onloadedmetadata).toBeNull();
        expect(zeroRes.createdVideo?.onerror).toBeNull();
        expect(zeroRes.pauseSpy).toHaveBeenCalledTimes(1);
        expect(zeroRes.stopSpy).toHaveBeenCalledTimes(1);
        expect(zeroRes.onBeforeGrab).toHaveBeenCalledTimes(1);
        expect(zeroRes.onAfterGrab).toHaveBeenCalledTimes(1);

        // Case B: Valid frame succeeds AND zeroes canvas dimensions + releases media in finally
        const okRes = await runCaptureScenario({ width: 1280, height: 720 });
        expect(okRes.handlersReadyAtSrcObjectAssign).toBe(true);
        expect(okRes.settled.ok).toBe(true);
        if (okRes.settled.ok) {
          expect(okRes.settled.val?.mimeType).toBe('image/webp');
          expect(okRes.settled.val?.sizeBytes).toBeGreaterThan(0);
        }
        expect(okRes.drawImageSpy).toHaveBeenCalledTimes(1);
        expect(okRes.createdCanvas?.width).toBe(0);
        expect(okRes.createdCanvas?.height).toBe(0);
        expect(okRes.createdVideo?.onloadedmetadata).toBeNull();
        expect(okRes.createdVideo?.onerror).toBeNull();
        expect(okRes.createdVideo?.srcObject).toBeNull();
        expect(okRes.pauseSpy).toHaveBeenCalledTimes(1);
        expect(okRes.stopSpy).toHaveBeenCalledTimes(1);
        expect(okRes.onAfterGrab).toHaveBeenCalledTimes(1);
      } finally {
        if (origMediaDevicesDesc) {
          Object.defineProperty(navigator, 'mediaDevices', origMediaDevicesDesc);
        } else {
          delete (navigator as { mediaDevices?: MediaDevices }).mediaDevices;
        }
      }
    });
  });

  /* ---------------------------------------------------------------------- */
  /* 2. FeedbackFloatingButton.tsx boundaries (WS2)                          */
  /* ---------------------------------------------------------------------- */
  describe('2. FeedbackFloatingButton.tsx boundaries (WS2)', () => {
    it('restores a focused floating trigger on reveal without stealing an explicit destination', async () => {
      const root = mountRoot(document.body.appendChild(document.createElement('div')));
      const onOpen = vi.fn();
      const renderButton = (hidden: boolean) => {
        root.render(<FeedbackFloatingButton summary={null} hidden={hidden} onOpen={onOpen} />);
      };
      await act(async () => renderButton(false));
      const fab = document.querySelector<HTMLButtonElement>('.cc-feedback-fab')!;
      const destination = document.body.appendChild(document.createElement('button'));
      for (const nextFocus of [null, destination]) {
        act(() => {
          fab.focus();
          fab.click();
          renderButton(true);
        });
        // Chromium blurs a visibility:hidden element before passive modal effects run.
        fab.blur();
        nextFocus?.focus();
        await act(async () => renderButton(false));
        expect(document.activeElement).toBe(nextFocus ?? fab);
      }
      expect(onOpen).toHaveBeenCalledTimes(2);
    });

    it('aborts active drag, cancels pending rAF, clears inline transform, and resets is-dragging on hidden=true, pointercancel, and lostpointercapture', async () => {
      const rafCallbacks = new Map<number, FrameRequestCallback>();
      let nextRafId = 1;
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          const id = nextRafId++;
          rafCallbacks.set(id, cb);
          return id;
        });
      const cancelRafSpy = vi
        .spyOn(window, 'cancelAnimationFrame')
        .mockImplementation((id: number) => {
          rafCallbacks.delete(id);
        });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onOpen = vi.fn();

      await act(async () => {
        root.render(
          <FeedbackFloatingButton summary={makeSummary()} hidden={false} onOpen={onOpen} />,
        );
      });

      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="feedback-floating-button"]',
      )!;
      btn.getBoundingClientRect = () =>
        ({
          top: 400,
          bottom: 440,
          left: 1180,
          right: 1260,
          width: 80,
          height: 40,
          x: 1180,
          y: 400,
          toJSON: () => {},
        }) as DOMRect;
      const releaseCaptureSpy = vi.fn();
      btn.setPointerCapture = vi.fn();
      btn.releasePointerCapture = releaseCaptureSpy;

      // Subcase A: hidden=true mid-drag after rAF applied transform + another rAF queued
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 400, pointerId: 7 }));
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: 320, pointerId: 7 }));
      });
      expect(btn.classList.contains('is-dragging')).toBe(true);
      expect(rafCallbacks.size).toBe(1);
      // Flush first rAF so inline transform is present
      const firstId = Array.from(rafCallbacks.keys())[0]!;
      rafCallbacks.get(firstId)!(16);
      rafCallbacks.delete(firstId);
      expect(btn.style.transform).toContain('translate3d(0,');

      // Queue another pending rAF then hide FAB mid-drag
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: 280, pointerId: 7 }));
      });
      const pendingId = Array.from(rafCallbacks.keys())[0]!;
      await act(async () => {
        root.render(
          <FeedbackFloatingButton summary={makeSummary()} hidden={true} onOpen={onOpen} />,
        );
      });
      expect(cancelRafSpy).toHaveBeenCalledWith(pendingId);
      expect(btn.classList.contains('is-dragging')).toBe(false);
      expect(btn.style.transform).toBe('');
      expect(btn.style.willChange).toBe('');
      expect(releaseCaptureSpy).toHaveBeenCalledWith(7);
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();

      // Re-show FAB
      await act(async () => {
        root.render(
          <FeedbackFloatingButton summary={makeSummary()} hidden={false} onOpen={onOpen} />,
        );
      });

      // Subcase B: pointercancel mid-drag
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 400, pointerId: 8 }));
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: 300, pointerId: 8 }));
      });
      expect(btn.classList.contains('is-dragging')).toBe(true);
      const cancelPendingId = Array.from(rafCallbacks.keys())[0]!;
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointercancel', { pointerId: 8 }));
      });
      expect(cancelRafSpy).toHaveBeenCalledWith(cancelPendingId);
      expect(btn.classList.contains('is-dragging')).toBe(false);
      expect(btn.style.transform).toBe('');
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();

      // Subcase C: lostpointercapture mid-drag
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 400, pointerId: 9 }));
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: 290, pointerId: 9 }));
      });
      expect(btn.classList.contains('is-dragging')).toBe(true);
      const lostPendingId = Array.from(rafCallbacks.keys())[0]!;
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('lostpointercapture', { pointerId: 9 }));
      });
      expect(cancelRafSpy).toHaveBeenCalledWith(lostPendingId);
      expect(btn.classList.contains('is-dragging')).toBe(false);
      expect(btn.style.transform).toBe('');
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();
      expect(rafSpy).toHaveBeenCalled();
    });

    it('batches drag moves in a single rAF with translate3d, commits clamped yRatio on pointerup, and stops suppressing clicks after 220ms', async () => {
      vi.useFakeTimers();
      const rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          rafCallbacks.push(cb);
          return rafCallbacks.length;
        });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onOpen = vi.fn();

      await act(async () => {
        root.render(
          <FeedbackFloatingButton summary={makeSummary()} hidden={false} onOpen={onOpen} />,
        );
      });

      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="feedback-floating-button"]',
      )!;
      btn.getBoundingClientRect = () =>
        ({
          top: 400,
          bottom: 440,
          left: 1180,
          right: 1260,
          width: 80,
          height: 40,
          x: 1180,
          y: 400,
          toJSON: () => {},
        }) as DOMRect;

      // Multiple pointermove events before rAF flushes should batch into a SINGLE rAF registration
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 400, pointerId: 1 }));
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: 360, pointerId: 1 }));
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: 300, pointerId: 1 }));
        btn.dispatchEvent(makePointerEvent('pointermove', { clientY: -500, pointerId: 1 })); // extreme top clamp
      });
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(btn.classList.contains('is-dragging')).toBe(true);

      // Flush rAF -> clamped top is MIN_TOP_PX (72), so dy = 72 - 400 = -328
      rafCallbacks.shift()!(16);
      expect(btn.style.transform).toBe('translate3d(0, -328px, 0) scale(1.04)');
      // Not persisted yet until pointerup
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();

      // Commit on pointerup
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointerup', { clientY: -500, pointerId: 1 }));
      });
      expect(btn.classList.contains('is-dragging')).toBe(false);
      expect(btn.style.transform).toBe('');
      const saved = Number(localStorage.getItem('cc_feedback_fab_y_ratio_v1'));
      expect(Number.isFinite(saved)).toBe(true);
      expect(saved).toBeGreaterThanOrEqual(0.08);
      expect(saved).toBeLessThanOrEqual(0.92);

      // Immediate synthetic click within 220ms is suppressed
      await act(async () => {
        btn.click();
      });
      expect(onOpen).not.toHaveBeenCalled();

      // After 220ms suppression window expires, normal click opens modal
      await act(async () => {
        vi.advanceTimersByTime(220);
      });
      await act(async () => {
        btn.click();
      });
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(onOpen).toHaveBeenCalledWith('submit');
    });

    it('resets saved position on double-click ONLY for fine mouse pointers and ignores touch or coarse double-taps', async () => {
      localStorage.setItem('cc_feedback_fab_y_ratio_v1', '0.42');
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <FeedbackFloatingButton summary={makeSummary()} hidden={false} onOpen={vi.fn()} />,
        );
      });

      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="feedback-floating-button"]',
      )!;
      expect(btn.style.top).toMatch(/^\d+px$/);

      // Case A: Fine viewport, but last pointerdown was touch -> double-click MUST NOT reset
      await act(async () => {
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 300, pointerType: 'touch' }));
        btn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      });
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBe('0.42');
      expect(btn.style.top).toMatch(/^\d+px$/);

      // Case B: Coarse mobile 375px viewport, even with mouse pointerType -> MUST NOT reset
      restoreViewport?.();
      restoreViewport = mockViewport(375, 'coarse', 667);
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 300, pointerType: 'mouse' }));
        btn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      });
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBe('0.42');

      // Case C: Fine desktop viewport + mouse pointerType -> double-click resets saved placement
      restoreViewport?.();
      restoreViewport = mockViewport(1280, 'fine', 844);
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
        btn.dispatchEvent(makePointerEvent('pointerdown', { clientY: 300, pointerType: 'mouse' }));
        btn.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      });
      expect(localStorage.getItem('cc_feedback_fab_y_ratio_v1')).toBeNull();
      expect(btn.style.top).toBe('');
    });

    it('builds enriched aria-label for reviewReadyCount, runningCount, and hasUnreadResult while enforcing data-tip XOR title', async () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Idle state
      await act(async () => {
        root.render(
          <FeedbackFloatingButton
            summary={makeSummary()}
            hasUnreadResult={false}
            onOpen={vi.fn()}
          />,
        );
      });
      const btn = container.querySelector<HTMLButtonElement>(
        '[data-testid="feedback-floating-button"]',
      )!;
      expect(btn.getAttribute('aria-label')).toBe('问题反馈与自优化');
      expect(btn.getAttribute('data-tip')).toBeTruthy();
      expect(btn.getAttribute('title')).toBeNull();
      expect(btn.getAttribute('data-no-drawer-swipe')).toBe('true');

      // Combined reviewReady + running + queued + unread state
      await act(async () => {
        root.render(
          <FeedbackFloatingButton
            summary={makeSummary({ reviewReady: 12, running: 1, queued: 2 })}
            hasUnreadResult={true}
            onOpen={vi.fn()}
          />,
        );
      });
      expect(btn.getAttribute('aria-label')).toBe(
        '问题反馈与自优化，12 项优化待确认，3 项自优化进行中，有新的优化回执可查看',
      );
      expect(btn.getAttribute('data-tip')).toContain('12 条反馈自优化已完成并待确认合入');
      expect(btn.getAttribute('title')).toBeNull();
      expect(container.querySelector('.cc-feedback-fab-badge.is-review')?.textContent).toBe('9+');

      // Running-only state
      await act(async () => {
        root.render(
          <FeedbackFloatingButton
            summary={makeSummary({ running: 2 })}
            hasUnreadResult={false}
            onOpen={vi.fn()}
          />,
        );
      });
      expect(btn.getAttribute('aria-label')).toBe('问题反馈与自优化，2 项自优化进行中');
      expect(btn.getAttribute('title')).toBeNull();
      expect(container.querySelector('.cc-feedback-fab-dot.is-running')).toBeTruthy();

      // Unread-only state
      await act(async () => {
        root.render(
          <FeedbackFloatingButton
            summary={makeSummary()}
            hasUnreadResult={true}
            onOpen={vi.fn()}
          />,
        );
      });
      expect(btn.getAttribute('aria-label')).toBe('问题反馈与自优化，有新的优化回执可查看');
      expect(btn.getAttribute('title')).toBeNull();
      expect(container.querySelector('.cc-feedback-fab-dot.is-unread')).toBeTruthy();
    });
  });

  /* ---------------------------------------------------------------------- */
  /* 3. FeedbackModal Escape, Back-Gesture, Body Lock & Discard Safety       */
  /* ---------------------------------------------------------------------- */
  describe('Feedback form and shared navigation', () => {
    it('keeps explanation Escape local, honors IME and restores the disclosure focus', async () => {
      const root = mountRoot(document.body.appendChild(document.createElement('div')));
      const props = makeModalProps();
      await act(async () => root.render(<FeedbackModal {...props} />));
      const guide = document.querySelector<HTMLDetailsElement>('.cc-feedback-guide')!;
      const trigger = guide.querySelector('summary')!;
      const editor = document.querySelector('textarea')!;
      const submit = document.querySelector<HTMLButtonElement>('[data-testid="feedback-submit-btn"]')!;
      expect(submit.disabled).toBe(true);
      expect(editor.getAttribute('aria-describedby')).toBe(document.querySelector('[id$="-draft-hint"]')?.id);
      await act(async () => {
        trigger.focus();
        trigger.click();
      });
      expect(guide.open).toBe(true);
      act(() => {
        dispatchKeyDown(trigger, 'Escape', { isComposing: true });
        dispatchKeyDown(trigger, 'Escape', { keyCode: 229 });
      });
      expect(guide.open).toBe(true);
      act(() => { dispatchKeyDown(trigger, 'Escape'); });
      expect(guide.open).toBe(false);
      expect(document.activeElement).toBe(trigger);
      expect(props.onClose).not.toHaveBeenCalled();
      act(() => { trigger.click(); });
      act(() => { editor.focus(); });
      expect(guide.open).toBe(false);
      act(() => { dispatchKeyDown(editor, 'Escape'); });
      expect(props.onClose).toHaveBeenCalledOnce();
    });

    it('retains the draft across a failed submission and locks retries until the delivery receipt', async () => {
      const root = mountRoot(document.body.appendChild(document.createElement('div')));
      const pending = createDeferred<Awaited<ReturnType<typeof learningsApi.submitFeedback>>>();
      const submitFeedback = vi.spyOn(learningsApi, 'submitFeedback')
        .mockRejectedValueOnce(new Error('网络中断，请重试'))
        .mockReturnValueOnce(pending.promise);
      const props = makeModalProps();
      await act(async () => root.render(<FeedbackModal {...props} />));
      const editor = document.querySelector('textarea')!;
      const submit = document.querySelector<HTMLButtonElement>('[data-testid="feedback-submit-btn"]')!;
      act(() => setNativeValue(editor, '手机切换输入法后无法提交'));
      await act(async () => submit.click());
      expect(editor.value).toBe('手机切换输入法后无法提交');
      expect(submit.disabled).toBe(false);
      expect(props.onFeedbackChanged).not.toHaveBeenCalled();
      act(() => {
        submit.click();
        submit.click();
      });
      expect(submitFeedback).toHaveBeenCalledTimes(2);
      expect(editor.disabled).toBe(true);
      act(() => { dispatchKeyDown(editor, 'Escape'); });
      expect(props.onClose).not.toHaveBeenCalled();
      const feedback = makeFeedbackItem({ status: 'queued', message: editor.value });
      await act(async () => {
        pending.resolve({ feedback, delivery: 'queued' });
        await pending.promise;
      });
      expect(props.onFeedbackChanged).toHaveBeenCalledWith(feedback);
      expect(document.querySelector('[data-testid="feedback-history-panel"]')).toBeTruthy();
    });

    it('keeps full messages and diagnostics accessible through pagination, filtering and deep links', async () => {
      const root = mountRoot(document.body.appendChild(document.createElement('div')));
      const items = Array.from({ length: 30 }, (_, index) => makeFeedbackItem({
        id: `entry-${index}`,
        status: 'failed',
        message: '工作台按钮被遮挡\n' + '受限视口'.repeat(60),
        resolutionSummary: '执行失败，可以重试',
        lastError: 'command_error: 诊断内容保留',
      }));
      const props = makeModalProps({ initialTab: 'history', feedbacks: items, summary: makeSummary({ total: 30, failed: 30 }) });
      const count = () => document.querySelectorAll('article.cc-feedback-item-card').length;
      await act(async () => root.render(<FeedbackModal {...props} />));
      expect(count()).toBe(12);
      const first = document.querySelector('article')!;
      for (const original of [items[0]!.message, items[0]!.lastError]) {
        const details = Array.from(first.querySelectorAll('details')).find((node) =>
          node.querySelector('p')?.textContent === original,
        )!;
        expect(details.open).toBe(false);
        expect(details.querySelector('summary')?.textContent).not.toContain('command_error:');
        act(() => details.querySelector('summary')!.click());
        expect(details.open).toBe(true);
      }
      const more = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('显示更多'))!;
      act(() => more.click());
      expect(count()).toBe(24);
      expect(document.activeElement).toBe(document.querySelectorAll('article')[12]);
      act(() => more.click());
      expect(count()).toBe(30);
      expect(document.activeElement).toBe(document.querySelectorAll('article')[24]);
      expect(document.querySelectorAll('.cc-feedback-item-actions .cc-btn-primary')).toHaveLength(0);
      await act(async () => root.render(<FeedbackModal {...props} highlightFeedbackId="entry-28" />));
      expect(document.querySelector('[data-testid="feedback-item-entry-28"]')?.classList.contains('is-highlighted')).toBe(true);
      const filters = document.querySelectorAll<HTMLButtonElement>('.cc-feedback-filter-pill');
      act(() => filters[1]!.click());
      expect(count()).toBe(0);
      act(() => filters[3]!.click());
      expect(count()).toBeGreaterThanOrEqual(12);
    });
  });

  describe('3. FeedbackModal Escape, Back-Gesture, Body Lock & Discard Safety (WS3 + B1 + N1-N3)', () => {
    it('acquires body.v3-model-sheet-open while open, releases cleanly on close/unmount, and pins initialFocusSelector across viewport resizes', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const props = makeModalProps({ open: true });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

      await act(async () => {
        root.render(<FeedbackModal {...props} />);
      });
      await act(async () => {
        vi.advanceTimersByTime(32);
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
      const textarea = container.querySelector<HTMLTextAreaElement>('#cc-feedback-msg-input')!;
      expect(document.activeElement).toBe(textarea);

      // User moves focus to the 体验优化 radio button inside modal
      const optRadio = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="radio"]')).find(
        (el) => el.textContent?.includes('体验优化'),
      )!;
      act(() => {
        optRadio.focus();
      });
      expect(document.activeElement).toBe(optRadio);

      // Viewport resizes across 860px boundary (desktop -> mobile 375px): useModalFocus must NOT tear down or steal focus
      restoreViewport?.();
      restoreViewport = mockViewport(375, 'coarse', 667);
      await act(async () => {
        window.dispatchEvent(new Event('resize'));
        root.render(
          <FeedbackModal
            {...props}
            contextSnapshot={{ ...props.contextSnapshot, viewportWidth: 375, viewportHeight: 667 }}
          />,
        );
      });
      await act(async () => {
        vi.advanceTimersByTime(32);
      });
      expect(document.activeElement).toBe(optRadio);

      // Closing modal releases body lock cleanly
      await act(async () => {
        root.render(<FeedbackModal {...props} open={false} />);
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);

      // Reopen on mobile viewport directly -> pinned initialFocusSelector targets close btn (avoiding keyboard pop-up)
      const mobileContainer = document.createElement('div');
      document.body.appendChild(mobileContainer);
      const mobileRoot = mountRoot(mobileContainer);
      await act(async () => {
        mobileRoot.render(<FeedbackModal {...props} open={true} />);
      });
      await act(async () => {
        vi.advanceTimersByTime(32);
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(true);
      expect(document.activeElement).toBe(
        mobileContainer.querySelector<HTMLButtonElement>('.v3-modal-close-btn'),
      );

      // Unmounting while open also releases body lock cleanly
      act(() => {
        mobileRoot.unmount();
      });
      expect(document.body.classList.contains('v3-model-sheet-open')).toBe(false);
    });

    it('enforces two-step ConfirmArm guards on 批准并合入主分支 and 清空草稿 with auto-disarm on tab/filter/reject/busy/empty transitions', async () => {
      const disposeDeferred = createDeferred<{ feedback: FeedbackReportItem; run: never }>();
      const disposeSpy = vi
        .spyOn(learningsApi, 'disposeFeedback')
        .mockReturnValue(disposeDeferred.promise);
      const retryDeferred = createDeferred<{
        feedback: FeedbackReportItem;
        delivery: 'dispatched';
      }>();
      vi.spyOn(learningsApi, 'retryFeedback').mockReturnValue(retryDeferred.promise);
      const submitDeferred = createDeferred<{
        feedback: FeedbackReportItem;
        delivery: 'dispatched';
      }>();
      vi.spyOn(learningsApi, 'submitFeedback').mockReturnValue(submitDeferred.promise);
      const reviewItem = makeFeedbackItem({ id: 'fb_merge_arm', status: 'review_ready' });
      const failedSibling = makeFeedbackItem({
        id: 'fb_failed_sibling',
        status: 'failed',
        optimizationRunId: 'por_sib_fail',
      });
      const onClose = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <FeedbackModal
            {...makeModalProps({
              initialTab: 'history',
              feedbacks: [reviewItem, failedSibling],
              summary: makeSummary({ total: 2, reviewReady: 1, failed: 1 }),
              onClose,
            })}
          />,
        );
      });

      const getMergeBtn = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) =>
            b.textContent?.includes('批准并合入主分支') ||
            b.textContent?.includes('确认合入主分支？'),
        )!;
      const getRejectBtn = () =>
        container.querySelector<HTMLButtonElement>('button[data-feedback-reject-trigger="fb_merge_arm"]')!;

      // 1) Arm merge -> verify armed text + tooltip exclusivity, then clicking 驳回 disarms merge
      await act(async () => {
        getMergeBtn().click();
      });
      expect(getMergeBtn().textContent).toContain('确认合入主分支？');
      expect(getMergeBtn().getAttribute('data-tip')).toContain('再次点击将立即把该自优化分支合入主分支');
      expect(getMergeBtn().getAttribute('title')).toBeNull();
      expect(disposeSpy).not.toHaveBeenCalled();

      await act(async () => {
        getRejectBtn().click();
      });
      expect(getMergeBtn().textContent).toContain('批准并合入主分支');
      // Close reject box so filter/tab tests stay clean
      await act(async () => {
        getRejectBtn().click();
      });

      // 2) Re-arm merge -> becoming busy via sibling retry auto-disarms merge
      await act(async () => {
        getMergeBtn().click();
      });
      expect(getMergeBtn().textContent).toContain('确认合入主分支？');
      const retrySiblingBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('重新发起自优化'),
      )!;
      await act(async () => {
        retrySiblingBtn.click();
      });
      expect(getMergeBtn().textContent).toContain('批准并合入主分支');
      await act(async () => {
        retryDeferred.resolve({ feedback: failedSibling, delivery: 'dispatched' });
        await Promise.resolve();
      });

      // 3) Re-arm merge -> switching historyFilter to done and back auto-disarms merge
      await act(async () => {
        getMergeBtn().click();
      });
      expect(getMergeBtn().textContent).toContain('确认合入主分支？');
      const doneFilterBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-feedback-filter-pill'),
      ).find((b) => b.textContent?.includes('已结束'))!;
      const allFilterBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-feedback-filter-pill'),
      ).find((b) => b.textContent?.includes('全部'))!;
      await act(async () => {
        doneFilterBtn.click();
      });
      await act(async () => {
        allFilterBtn.click();
      });
      expect(getMergeBtn().textContent).toContain('批准并合入主分支');

      // 4) Re-arm merge -> switching tab history -> submit -> history auto-disarms merge
      await act(async () => {
        getMergeBtn().click();
      });
      expect(getMergeBtn().textContent).toContain('确认合入主分支？');
      const submitTab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0]!;
      const historyTab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!;
      await act(async () => {
        submitTab.click();
      });

      // 5) Clear draft two-step ConfirmArm on submit tab
      const getTextarea = () =>
        container.querySelector<HTMLTextAreaElement>('#cc-feedback-msg-input')!;
      await act(async () => {
        setNativeValue(getTextarea(), '草稿测试内容');
      });
      const getClearBtn = () =>
        container.querySelector<HTMLButtonElement>('.cc-feedback-clear-link');
      expect(getClearBtn()?.textContent).toBe('清空草稿');

      // 1st click arms 确认清空？ without clearing draft
      await act(async () => {
        getClearBtn()!.click();
      });
      expect(getClearBtn()?.textContent).toBe('确认清空？');
      expect(getClearBtn()?.classList.contains('is-armed')).toBe(true);
      expect(getTextarea().value).toBe('草稿测试内容');

      // Escape disarms without closing modal
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(getClearBtn()?.textContent).toBe('清空草稿');
      expect(onClose).not.toHaveBeenCalled();

      // Re-arm -> switching tab to history and back auto-disarms clearDraftConfirm
      await act(async () => {
        getClearBtn()!.click();
      });
      expect(getClearBtn()?.textContent).toBe('确认清空？');
      await act(async () => {
        historyTab.click();
      });
      // Confirm merge arm had been disarmed on tab switch too
      expect(getMergeBtn().textContent).toContain('批准并合入主分支');
      await act(async () => {
        submitTab.click();
      });
      expect(getClearBtn()?.textContent).toBe('清空草稿');

      // Re-arm -> becoming busy via submit auto-disarms clearDraftConfirm
      await act(async () => {
        getClearBtn()!.click();
      });
      expect(getClearBtn()?.textContent).toBe('确认清空？');
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="feedback-submit-btn"]')!.click();
      });
      expect(getClearBtn()?.textContent).toBe('清空草稿');
      expect(getClearBtn()?.disabled).toBe(true);
      await act(async () => {
        submitDeferred.reject(new Error('模拟失败保留草稿'));
        await Promise.resolve();
      });

      // Re-arm -> clearing textarea manually to empty auto-disarms
      await act(async () => {
        getClearBtn()!.click();
      });
      expect(getClearBtn()?.textContent).toBe('确认清空？');
      await act(async () => {
        setNativeValue(getTextarea(), '');
      });
      expect(getClearBtn()).toBeNull();

      // Re-enter text -> 1st click arms, 2nd click clears draft
      await act(async () => {
        setNativeValue(getTextarea(), '待清空草稿');
      });
      await act(async () => {
        getClearBtn()!.click();
      });
      expect(getClearBtn()?.textContent).toBe('确认清空？');
      await act(async () => {
        getClearBtn()!.click();
      });
      expect(getTextarea().value).toBe('');
      expect(getClearBtn()).toBeNull();
    });

    it('guards unsaved screenshots and rejectNotesById via discard ConfirmModal, preserves reject note across toggle, and clears rejectingId on tab/filter switch (B1)', async () => {
      const reviewItem = makeFeedbackItem({ id: 'fb_b1_1', status: 'review_ready' });
      const onClose = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <FeedbackModal
            {...makeModalProps({
              initialTab: 'submit',
              feedbacks: [reviewItem],
              summary: makeSummary({ total: 1, reviewReady: 1 }),
              onClose,
            })}
          />,
        );
      });

      // Attach an in-memory screenshot -> close button / backdrop / 取消 / Escape all open discard ConfirmModal
      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(fileInput, 'files', {
        value: [makePngFile('unsaved.png')],
        configurable: true,
      });
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(container.querySelector('.cc-feedback-thumb-preview')).toBeTruthy();

      const getConfirmCard = () => document.body.querySelector('.v3-confirm-modal-card');
      const clickContinueEditing = async () => {
        const cancelBtn = Array.from(
          document.body.querySelectorAll<HTMLButtonElement>('.v3-confirm-modal-card button'),
        ).find((b) => b.textContent?.includes('继续编辑'))!;
        await act(async () => {
          cancelBtn.click();
        });
      };

      // 1) Header × button opens ConfirmModal
      await act(async () => {
        container.querySelector<HTMLButtonElement>('button[aria-label="关闭反馈弹窗"]')!.click();
      });
      expect(getConfirmCard()?.textContent).toContain('放弃未保存内容并关闭？');
      expect(getConfirmCard()?.textContent).toContain('1 张截图');
      expect(onClose).not.toHaveBeenCalled();
      await clickContinueEditing();
      expect(getConfirmCard()).toBeNull();

      // 2) Backdrop click opens ConfirmModal
      await act(async () => {
        container.querySelector<HTMLDivElement>('[data-testid="feedback-modal-backdrop"]')!.click();
      });
      expect(getConfirmCard()).toBeTruthy();
      await clickContinueEditing();

      // 3) 取消 button opens ConfirmModal
      const cancelSubmitBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-feedback-submit-bar button'),
      ).find((b) => b.textContent?.trim() === '取消')!;
      await act(async () => {
        cancelSubmitBtn.click();
      });
      expect(getConfirmCard()).toBeTruthy();
      await clickContinueEditing();

      // 4) Escape opens ConfirmModal
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(getConfirmCard()).toBeTruthy();
      await clickContinueEditing();

      // Remove screenshot so we can isolate rejectNotesById + B1 behavior cleanly
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.cc-feedback-thumb-remove')!.click();
      });
      expect(container.querySelector('.cc-feedback-thumb-preview')).toBeNull();

      // Switch to history tab, open reject box, type a note, collapse & reopen -> note preserved!
      const [submitTab, historyTab] = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="tab"]'),
      );
      await act(async () => {
        historyTab!.click();
      });
      const rejectTrigger = container.querySelector<HTMLButtonElement>(
        'button[data-feedback-reject-trigger="fb_b1_1"]',
      )!;
      await act(async () => {
        rejectTrigger.click();
      });
      const rejectInput = container.querySelector<HTMLInputElement>('.cc-feedback-reject-box input')!;
      await act(async () => {
        setNativeValue(rejectInput, '请补充 320px 回归测试');
      });
      // Collapse reject box
      await act(async () => {
        rejectTrigger.click();
      });
      expect(container.querySelector('.cc-feedback-reject-box')).toBeNull();
      // Reopen -> typed note is preserved
      await act(async () => {
        rejectTrigger.click();
      });
      expect(
        container.querySelector<HTMLInputElement>('.cc-feedback-reject-box input')?.value,
      ).toBe('请补充 320px 回归测试');

      // B1: Switching history -> submit while reject box is open MUST auto-clear rejectingId!
      // Pressing Escape on submit tab must NOT be swallowed by ghost rejectingId; because
      // rejectNotesById is non-empty, Escape immediately invokes requestClose -> opens ConfirmModal!
      await act(async () => {
        submitTab!.click();
      });
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(getConfirmCard()?.textContent).toContain('尚未提交的驳回原因');
      await clickContinueEditing();

      // Switch back to history -> reject box is closed (rejectingId stayed cleared), reopen & clear note
      await act(async () => {
        historyTab!.click();
      });
      expect(container.querySelector('.cc-feedback-reject-box')).toBeNull();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[data-feedback-reject-trigger="fb_b1_1"]')!
          .click();
      });
      await act(async () => {
        setNativeValue(
          container.querySelector<HTMLInputElement>('.cc-feedback-reject-box input')!,
          '',
        );
      });

      // B1: Changing historyFilter away from review_ready item clears rejectingId -> Escape closes cleanly
      const doneFilterBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-feedback-filter-pill'),
      ).find((b) => b.textContent?.includes('已结束'))!;
      await act(async () => {
        doneFilterBtn.click();
      });
      expect(container.querySelector('.cc-feedback-reject-box')).toBeNull();
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('runs single LIFO useBackDismiss (Lightbox closes while busy, local-only arm check, reject box, discard ConfirmModal) and restores Lightbox focus with detached-trigger fallback (N2 + N3)', async () => {
      vi.useFakeTimers();
      restoreViewport?.();
      restoreViewport = mockViewport(375, 'coarse', 667);

      const disposeDeferred = createDeferred<{ feedback: FeedbackReportItem; run: never }>();
      vi.spyOn(learningsApi, 'disposeFeedback').mockReturnValue(disposeDeferred.promise);

      const reviewWithAttachment = makeFeedbackItem({
        id: 'fb_lifo_1',
        status: 'review_ready',
        attachments: [
          {
            id: 'att_lifo_1',
            name: 'capture.png',
            mimeType: 'image/png',
            sizeBytes: 1200,
            dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
      });

      const onClose = vi.fn();

      // Sibling component with an UNRELATED global ConfirmArm (tests N2: Back must not be fooled!)
      function LifoTestHarness({
        items,
        open,
      }: {
        items: FeedbackReportItem[];
        open: boolean;
      }) {
        const externalArm = useConfirmArm(10_000);
        return (
          <div>
            <button
              type="button"
              data-testid="arm-external"
              onClick={() => externalArm.trigger(() => {})}
            >
              {externalArm.armed ? 'external-armed' : 'external-idle'}
            </button>
            <FeedbackModal
              {...makeModalProps({
                open,
                initialTab: 'history',
                feedbacks: items,
                summary: makeSummary({ total: items.length, reviewReady: items.length }),
                onClose,
              })}
            />
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<LifoTestHarness items={[reviewWithAttachment]} open={true} />);
        vi.advanceTimersByTime(32);
      });

      // 1) Local merge arm: Back disarms local merge arm without closing modal
      const getMergeBtn = () =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
          (b) =>
            b.textContent?.includes('批准并合入主分支') ||
            b.textContent?.includes('确认合入主分支？'),
        )!;
      await act(async () => {
        getMergeBtn().click();
      });
      expect(getMergeBtn().textContent).toContain('确认合入主分支？');
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(getMergeBtn().textContent).toContain('批准并合入主分支');
      expect(onClose).not.toHaveBeenCalled();

      // 2) Start busy history action (merge in-flight), open Lightbox, fail image load, then Back MUST still close Lightbox (N2)!
      await act(async () => {
        getMergeBtn().click(); // arm
      });
      await act(async () => {
        getMergeBtn().click(); // start in-flight merge (busyActionKey = 'fb_lifo_1:merge')
      });
      const thumbBtn = container.querySelector<HTMLButtonElement>('.cc-feedback-mini-thumb')!;
      await act(async () => {
        thumbBtn.click();
        vi.advanceTimersByTime(32);
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeTruthy();

      // Trigger lightbox image error -> shows error StatePanel
      const lbImg = container.querySelector<HTMLImageElement>(
        '[data-testid="feedback-lightbox"] img',
      )!;
      await act(async () => {
        lbImg.dispatchEvent(new Event('error'));
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')?.textContent).toContain(
        '截图加载失败',
      );

      // Back closes Lightbox EVEN WHILE merge action is busy (N2), resets lightboxImgError, and restores focus to thumbBtn!
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        vi.advanceTimersByTime(32);
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(thumbBtn);

      // While still busy with Lightbox closed, Back is absorbed (does NOT close modal)
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).not.toHaveBeenCalled();

      // Reopen Lightbox -> lightboxImgError was reset so <img> renders cleanly again!
      await act(async () => {
        thumbBtn.click();
        vi.advanceTimersByTime(32);
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"] img')).toBeTruthy();

      // N3: Detach the trigger button (simulate thumbnail replaced/removed) before closing Lightbox
      await act(async () => {
        root.render(
          <LifoTestHarness
            items={[{ ...reviewWithAttachment, attachments: [] }]}
            open={true}
          />,
        );
      });
      expect(thumbBtn.isConnected).toBe(false);
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="关闭截图预览"]')!
          .click();
        vi.advanceTimersByTime(32);
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeNull();
      // Falls back deterministically to cardRef!
      expect(document.activeElement).toBe(
        container.querySelector<HTMLElement>('[data-testid="feedback-modal-card"]'),
      );

      // Settle busy merge action
      await act(async () => {
        disposeDeferred.resolve({
          feedback: { ...reviewWithAttachment, attachments: [], status: 'review_ready' },
          run: {} as never,
        });
        await Promise.resolve();
      });

      // 3) Reject box open with unsaved note -> 1st Back closes reject box, 2nd Back opens discard ConfirmModal, 3rd Back cancels ConfirmModal
      const rejectTrigger = container.querySelector<HTMLButtonElement>(
        'button[data-feedback-reject-trigger="fb_lifo_1"]',
      )!;
      await act(async () => {
        rejectTrigger.click();
      });
      await act(async () => {
        setNativeValue(
          container.querySelector<HTMLInputElement>('.cc-feedback-reject-box input')!,
          '先不合入',
        );
      });
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        vi.advanceTimersByTime(32);
      });
      expect(container.querySelector('.cc-feedback-reject-box')).toBeNull();
      expect(document.activeElement).toBe(rejectTrigger);

      // 2nd Back sees unsaved reject note -> opens discard ConfirmModal
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        vi.advanceTimersByTime(32);
      });
      expect(document.body.querySelector('.v3-confirm-modal-card')).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      // 3rd Back dismisses ConfirmModal via ConfirmModal's top LIFO entry
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        vi.advanceTimersByTime(32);
      });
      expect(document.body.querySelector('.v3-confirm-modal-card')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Clear reject note so modal is clean
      await act(async () => {
        rejectTrigger.click();
      });
      await act(async () => {
        setNativeValue(
          container.querySelector<HTMLInputElement>('.cc-feedback-reject-box input')!,
          '',
        );
      });
      await act(async () => {
        rejectTrigger.click();
      });

      // 4) N2: Arm an UNRELATED external ConfirmArm outside FeedbackModal -> Back MUST NOT be fooled and closes FeedbackModal cleanly!
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="arm-external"]')!.click();
      });
      expect(container.querySelector('[data-testid="arm-external"]')?.textContent).toBe(
        'external-armed',
      );
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('yields capture-phase Escape to higher stacked modals, active confirm arms, and busy discard while strictly guarding IME 229/isComposing', async () => {
      const disposeDeferred = createDeferred<{ feedback: FeedbackReportItem; run: never }>();
      const disposeSpy = vi
        .spyOn(learningsApi, 'disposeFeedback')
        .mockReturnValue(disposeDeferred.promise);
      const submitSpy = vi.spyOn(learningsApi, 'submitFeedback');

      const reviewItem = makeFeedbackItem({
        id: 'fb_esc_1',
        status: 'review_ready',
        attachments: [
          {
            id: 'att_esc_1',
            name: 'proof.png',
            mimeType: 'image/png',
            sizeBytes: 900,
            dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
          },
        ],
      });
      const onClose = vi.fn();

      function EscapeHarness() {
        const [extModalOpen, setExtModalOpen] = useState(false);
        const extArm = useConfirmArm(10_000);
        return (
          <div>
            <button
              type="button"
              data-testid="toggle-ext-modal"
              onClick={() => setExtModalOpen((v) => !v)}
            >
              toggle-ext-modal
            </button>
            <button
              type="button"
              data-testid="arm-ext"
              onClick={() => extArm.trigger(() => {})}
            >
              {extArm.armed ? 'armed' : 'idle'}
            </button>
            <FeedbackModal
              {...makeModalProps({
                open: true,
                initialTab: 'history',
                feedbacks: [reviewItem],
                summary: makeSummary({ total: 1, reviewReady: 1 }),
                onClose,
              })}
            />
            {extModalOpen && (
              <div
                className="v3-modal-backdrop"
                role="dialog"
                aria-modal="true"
                style={{ zIndex: 250 }}
                data-testid="higher-stacked-modal"
              >
                <div className="v3-modal-card">higher</div>
              </div>
            )}
          </div>
        );
      }

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(<EscapeHarness />);
      });

      // Open Lightbox -> IME Escape (229 & isComposing) must NOT close Lightbox
      await act(async () => {
        container.querySelector<HTMLButtonElement>('.cc-feedback-mini-thumb')!.click();
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeTruthy();

      await act(async () => {
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
        dispatchKeyDown(window, 'Escape', { isComposing: true });
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeTruthy();

      // Higher stacked modal (z-index 250) mounted above Lightbox -> Escape must yield (not close Lightbox!)
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="toggle-ext-modal"]')!.click();
      });
      expect(container.querySelector('[data-testid="higher-stacked-modal"]')).toBeTruthy();
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      // Remove higher modal, close Lightbox cleanly
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="toggle-ext-modal"]')!.click();
      });
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('[data-testid="feedback-lightbox"]')).toBeNull();

      // Open reject box -> arm external ConfirmArm -> Escape yields to hasActiveConfirmArm() first!
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[data-feedback-reject-trigger="fb_esc_1"]')!
          .click();
      });
      expect(container.querySelector('.cc-feedback-reject-box')).toBeTruthy();

      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="arm-ext"]')!.click();
      });
      expect(container.querySelector('[data-testid="arm-ext"]')?.textContent).toBe('armed');
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      // ConfirmArm disarmed, reject box remained open!
      expect(container.querySelector('[data-testid="arm-ext"]')?.textContent).toBe('idle');
      expect(container.querySelector('.cc-feedback-reject-box')).toBeTruthy();

      // IME 229 / isComposing Enter in reject input must NOT submit discard
      const rejectInput = container.querySelector<HTMLInputElement>('.cc-feedback-reject-box input')!;
      await act(async () => {
        dispatchKeyDown(rejectInput, 'Enter', { keyCode: 229 });
        dispatchKeyDown(rejectInput, 'Enter', { isComposing: true });
      });
      expect(disposeSpy).not.toHaveBeenCalled();

      // Non-IME Enter starts busy discard (busyActionKey === 'fb_esc_1:discard')
      await act(async () => {
        dispatchKeyDown(rejectInput, 'Enter');
      });
      expect(disposeSpy).toHaveBeenCalledTimes(1);

      // While discard is busy, Escape MUST NOT close reject box or modal
      await act(async () => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(container.querySelector('.cc-feedback-reject-box')).toBeTruthy();
      expect(onClose).not.toHaveBeenCalled();

      // Settle discard
      await act(async () => {
        disposeDeferred.resolve({
          feedback: { ...reviewItem, status: 'discarded' },
          run: {} as never,
        });
        await Promise.resolve();
      });

      // Switch to submit tab: IME guards on textarea Cmd+Enter and dropzone Enter/Space
      const submitTab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0]!;
      await act(async () => {
        submitTab.click();
      });
      const textarea = container.querySelector<HTMLTextAreaElement>('#cc-feedback-msg-input')!;
      await act(async () => {
        setNativeValue(textarea, '输入法组合态测试');
      });
      await act(async () => {
        dispatchKeyDown(textarea, 'Enter', { metaKey: true, keyCode: 229 });
        dispatchKeyDown(textarea, 'Enter', { ctrlKey: true, isComposing: true });
      });
      expect(submitSpy).not.toHaveBeenCalled();

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      const fileClickSpy = vi.spyOn(fileInput, 'click');
      const dropzone = container.querySelector<HTMLElement>('.cc-feedback-dropzone')!;
      await act(async () => {
        dispatchKeyDown(dropzone, 'Enter', { keyCode: 229 });
        dispatchKeyDown(dropzone, ' ', { isComposing: true });
      });
      expect(fileClickSpy).not.toHaveBeenCalled();
    });
  });

  /* ---------------------------------------------------------------------- */
  /* 4. FeedbackModal Action-Scoped Concurrency, Async Epoch & WAI-ARIA      */
  /* ---------------------------------------------------------------------- */
  describe('4. FeedbackModal Action-Scoped Concurrency, Async Epoch & WAI-ARIA (WS3 + N1)', () => {
    it('scopes busyActionKey spinner strictly to the clicked action while disabling sibling actions without false spinners', async () => {
      const discardDeferred = createDeferred<{ feedback: FeedbackReportItem; run: never }>();
      const retryDeferred = createDeferred<{
        feedback: FeedbackReportItem;
        delivery: 'dispatched';
      }>();
      vi.spyOn(learningsApi, 'disposeFeedback').mockReturnValue(discardDeferred.promise);
      vi.spyOn(learningsApi, 'retryFeedback').mockReturnValue(retryDeferred.promise);

      const reviewItem = makeFeedbackItem({ id: 'fb_scope_rev', status: 'review_ready' });
      const failedItem = makeFeedbackItem({
        id: 'fb_scope_fail',
        status: 'failed',
        optimizationRunId: 'por_fail',
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <FeedbackModal
            {...makeModalProps({
              initialTab: 'history',
              feedbacks: [reviewItem, failedItem],
              summary: makeSummary({ total: 2, reviewReady: 1, failed: 1 }),
            })}
          />,
        );
      });

      // 1) Open reject box on reviewItem and click 确认驳回
      const revCard = container.querySelector<HTMLElement>('[data-testid="feedback-item-fb_scope_rev"]')!;
      await act(async () => {
        revCard
          .querySelector<HTMLButtonElement>('button[data-feedback-reject-trigger="fb_scope_rev"]')!
          .click();
      });
      const confirmDiscardBtn = Array.from(
        revCard.querySelectorAll<HTMLButtonElement>('.cc-feedback-reject-actions button'),
      ).find((b) => b.textContent?.includes('确认驳回'))!;
      await act(async () => {
        confirmDiscardBtn.click();
      });

      // ONLY 确认驳回 shows 驳回中… spinner; sibling 批准并合入主分支 is disabled WITHOUT 合入中…
      expect(confirmDiscardBtn.textContent).toContain('驳回中…');
      expect(confirmDiscardBtn.disabled).toBe(true);
      const mergeBtn = Array.from(revCard.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('批准并合入主分支'),
      )!;
      expect(mergeBtn).toBeTruthy();
      expect(mergeBtn.disabled).toBe(true);
      expect(mergeBtn.textContent).not.toContain('合入中…');

      // Resolve discard so we can test retry action scoping
      await act(async () => {
        discardDeferred.resolve({
          feedback: { ...reviewItem, status: 'discarded' },
          run: {} as never,
        });
        await Promise.resolve();
      });

      // 2) Click 转交管家会话 on failedItem -> ONLY 转交管家会话 shows 转交中…; 重新发起自优化 disabled WITHOUT 启动中…
      const failCard = container.querySelector<HTMLElement>(
        '[data-testid="feedback-item-fb_scope_fail"]',
      )!;
      const residentRetryBtn = Array.from(failCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('转交管家会话'),
      )!;
      const pipelineRetryBtn = Array.from(failCard.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('重新发起自优化'),
      )!;
      await act(async () => {
        residentRetryBtn.click();
      });

      expect(residentRetryBtn.textContent).toContain('转交中…');
      expect(residentRetryBtn.disabled).toBe(true);
      expect(pipelineRetryBtn.disabled).toBe(true);
      expect(pipelineRetryBtn.textContent).toContain('重新发起自优化');
      expect(pipelineRetryBtn.textContent).not.toContain('启动中…');

      await act(async () => {
        retryDeferred.resolve({
          feedback: { ...failedItem, status: 'running' },
          delivery: 'dispatched',
        });
        await Promise.resolve();
      });
    });

    it('guards synchronous double-submit/double-refresh, invalidates late handleAddFiles via draftEpochRef (N1), shows cached listError banner, and gates handlePaste', async () => {
      const submitDeferred = createDeferred<{
        feedback: FeedbackReportItem;
        delivery: 'dispatched';
      }>();
      const submitSpy = vi
        .spyOn(learningsApi, 'submitFeedback')
        .mockReturnValueOnce(submitDeferred.promise);
      const refreshDeferred = createDeferred<void>();
      const onRefreshList = vi.fn().mockReturnValueOnce(refreshDeferred.promise);
      const onToast = vi.fn();

      const cachedItem = makeFeedbackItem({ id: 'fb_cached_1', status: 'completed' });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <FeedbackModal
            {...makeModalProps({
              initialTab: 'submit',
              feedbacks: [cachedItem],
              summary: makeSummary({ total: 1, completed: 1 }),
              listError: '上游网关 502',
              onRefreshList,
              onToast,
            })}
          />,
        );
      });

      // 1) N1 draftEpochRef across Clear Draft: start slow file read -> clear draft -> resolve file read -> MUST NOT pollute!
      const textarea = container.querySelector<HTMLTextAreaElement>('#cc-feedback-msg-input')!;
      await act(async () => {
        setNativeValue(textarea, '准备清空的草稿');
      });

      const slowBuf1 = createDeferred<ArrayBuffer>();
      const slowFile1 = new File([new Uint8Array([1, 2, 3, 4])], 'late-after-clear.png', {
        type: 'image/png',
      });
      Object.defineProperty(slowFile1, 'arrayBuffer', {
        configurable: true,
        value: () => slowBuf1.promise,
      });

      const fileInput = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(fileInput, 'files', { value: [slowFile1], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      });

      // Arm & confirm Clear Draft while slowFile1 is still reading
      const clearBtn = container.querySelector<HTMLButtonElement>('.cc-feedback-clear-link')!;
      await act(async () => {
        clearBtn.click();
      });
      await act(async () => {
        clearBtn.click();
      });

      // Resolve slowFile1 late -> draftEpochRef changed, so thumbnail MUST NOT appear!
      await act(async () => {
        slowBuf1.resolve(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('.cc-feedback-thumb-preview')).toBeNull();

      // 2) N1 draftEpochRef across Submit + synchronous double-submit protection + paste ignored while submitting
      await act(async () => {
        setNativeValue(textarea, '正式提交反馈');
      });
      const slowBuf2 = createDeferred<ArrayBuffer>();
      const slowFile2 = new File([new Uint8Array([1, 2, 3, 4])], 'late-after-submit.png', {
        type: 'image/png',
      });
      Object.defineProperty(slowFile2, 'arrayBuffer', {
        configurable: true,
        value: () => slowBuf2.promise,
      });
      Object.defineProperty(fileInput, 'files', { value: [slowFile2], configurable: true });
      await act(async () => {
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      });

      const submitBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="feedback-submit-btn"]',
      )!;
      // Two synchronous clicks in same tick -> submitInFlightRef guarantees exactly 1 call!
      await act(async () => {
        submitBtn.click();
        submitBtn.click();
      });
      expect(submitSpy).toHaveBeenCalledTimes(1);

      // Paste while submitting is ignored
      const card = container.querySelector<HTMLElement>('[data-testid="feedback-modal-card"]')!;
      const pasteWhileSubmitting = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteWhileSubmitting, 'clipboardData', {
        value: {
          items: [{ kind: 'file', getAsFile: () => makePngFile('pasted-busy.png') }],
        },
      });
      await act(async () => {
        card.dispatchEvent(pasteWhileSubmitting);
      });
      expect(pasteWhileSubmitting.defaultPrevented).toBe(false);

      // Complete submit -> increments draftEpochRef and switches to history tab
      await act(async () => {
        submitDeferred.resolve({ feedback: cachedItem, delivery: 'dispatched' });
        await Promise.resolve();
      });

      // Resolve slowFile2 late after submit
      await act(async () => {
        slowBuf2.resolve(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer);
        await Promise.resolve();
        await Promise.resolve();
      });

      // 3) On history tab: handlePaste is ignored, cached listError Banner + 重试 renders, and double-refresh is deduped with error toast
      const pasteOnHistory = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(pasteOnHistory, 'clipboardData', {
        value: {
          items: [{ kind: 'file', getAsFile: () => makePngFile('pasted-history.png') }],
        },
      });
      await act(async () => {
        card.dispatchEvent(pasteOnHistory);
      });
      expect(pasteOnHistory.defaultPrevented).toBe(false);

      // Verify listError banner renders even though feedbacks.length === 1
      const errorBanner = container.querySelector<HTMLElement>('.cc-banner.cc-banner-error');
      expect(errorBanner?.textContent).toContain('刷新反馈列表失败：上游网关 502');
      const retryBannerBtn = Array.from(errorBanner!.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.includes('重试'),
      )!;
      expect(retryBannerBtn).toBeTruthy();

      // Finish the silent refresh triggered by submit first
      await act(async () => {
        refreshDeferred.resolve(undefined);
        await Promise.resolve();
      });

      // Now test manual refresh double-click guard + error toast
      const manualRefreshDeferred = createDeferred<void>();
      onRefreshList.mockReturnValueOnce(manualRefreshDeferred.promise);
      const callsBefore = onRefreshList.mock.calls.length;
      const refreshBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-feedback-history-actions button'),
      ).find((b) => b.textContent?.includes('刷新'))!;
      await act(async () => {
        refreshBtn.click();
        refreshBtn.click();
      });
      expect(onRefreshList.mock.calls.length).toBe(callsBefore + 1);

      await act(async () => {
        manualRefreshDeferred.reject(new Error('网络中断'));
        await Promise.resolve();
      });
      expect(onToast).toHaveBeenCalledWith(expect.stringContaining('网络中断'), { tone: 'error' });

      // Switch back to submit tab and verify late slowFile2 & ignored pastes did NOT pollute screenshots
      const submitTab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[0]!;
      await act(async () => {
        submitTab.click();
      });
      expect(container.querySelector('.cc-feedback-thumb-preview')).toBeNull();
    });

    it('implements WAI-ARIA tablist, both radiogroups (locked during submitting), aria-pressed filters, aria-expanded actions, and .sr-only stage status', async () => {
      const submitDeferred = createDeferred<{
        feedback: FeedbackReportItem;
        delivery: 'dispatched';
      }>();
      vi.spyOn(learningsApi, 'submitFeedback').mockReturnValue(submitDeferred.promise);
      vi.spyOn(learningsApi, 'getOptimizationRunDiff').mockResolvedValue({
        runId: 'por_aria_1',
        projectId: 'prj_cc',
        branchName: 'evo/aria',
        status: 'review_ready',
        totalAdditions: 2,
        totalDeletions: 1,
        files: [{ path: 'a.ts', additions: 2, deletions: 1, patch: '@@ -1 +1 @@\n+x' }],
      });

      const ariaItem = makeFeedbackItem({
        id: 'fb_aria_1',
        status: 'review_ready',
        optimizationRunId: 'por_aria_1',
        stages: [
          { role: 'scanner', status: 'passed', round: 0 },
          { role: 'architect', status: 'rework', round: 1 },
          { role: 'implementer', status: 'failed', round: 1 },
        ],
      });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      await act(async () => {
        root.render(
          <FeedbackModal
            {...makeModalProps({
              initialTab: 'submit',
              feedbacks: [ariaItem],
              summary: makeSummary({ total: 1, reviewReady: 1 }),
            })}
          />,
        );
      });

      // 1) Tablist ARIA + roving tabIndex + IME-guarded Arrow/Home/End moving activeElement
      const tablist = container.querySelector<HTMLElement>('.cc-feedback-tabs[role="tablist"]')!;
      const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
      expect(tabs).toHaveLength(2);
      expect(tabs.map((t) => t.tabIndex)).toEqual([0, -1]);
      expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['true', 'false']);
      const submitPanel = container.querySelector<HTMLElement>('[role="tabpanel"]')!;
      expect(submitPanel.id).toBe(tabs[0]!.getAttribute('aria-controls'));
      expect(submitPanel.getAttribute('aria-labelledby')).toBe(tabs[0]!.id);

      // IME 229 on tablist does NOT move tab or focus
      act(() => {
        tabs[0]!.focus();
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { keyCode: 229 });
        dispatchKeyDown(tabs[0]!, 'ArrowRight', { isComposing: true });
      });
      expect(document.activeElement).toBe(tabs[0]);
      expect(tabs[0]!.getAttribute('aria-selected')).toBe('true');

      // ArrowRight -> switches to history tab and moves activeElement
      await act(async () => {
        dispatchKeyDown(tabs[0]!, 'ArrowRight');
      });
      expect(document.activeElement).toBe(tabs[1]);
      expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0]);
      const historyPanel = container.querySelector<HTMLElement>('[role="tabpanel"]')!;
      expect(historyPanel.id).toBe(tabs[1]!.getAttribute('aria-controls'));
      expect(historyPanel.getAttribute('aria-labelledby')).toBe(tabs[1]!.id);

      // Verify aria-pressed on filter pills, aria-expanded on 查看 Diff & 驳回, and .sr-only stage status
      const filterPills = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.cc-feedback-filter-pill'),
      );
      expect(filterPills.map((p) => p.getAttribute('aria-pressed'))).toEqual([
        'true',
        'false',
        'false',
        'false',
      ]);
      await act(async () => {
        filterPills[2]!.click(); // 待确认
      });
      expect(filterPills[2]!.getAttribute('aria-pressed')).toBe('true');
      expect(filterPills[0]!.getAttribute('aria-pressed')).toBe('false');

      const diffBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('查看 Diff'),
      )!;
      expect(diffBtn.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        diffBtn.click();
        await Promise.resolve();
      });
      expect(diffBtn.getAttribute('aria-expanded')).toBe('true');
      expect(diffBtn.getAttribute('aria-controls')).toBeTruthy();

      const rejectBtn = container.querySelector<HTMLButtonElement>(
        'button[data-feedback-reject-trigger="fb_aria_1"]',
      )!;
      expect(rejectBtn.getAttribute('aria-expanded')).toBe('false');
      await act(async () => {
        rejectBtn.click();
      });
      expect(rejectBtn.getAttribute('aria-expanded')).toBe('true');
      expect(rejectBtn.getAttribute('aria-controls')).toBeTruthy();

      const stageChips = Array.from(container.querySelectorAll<HTMLElement>('.cc-feedback-stage-chip'));
      expect(stageChips).toHaveLength(6);
      expect(stageChips[0]!.querySelector('.cc-feedback-stage-glyph')?.getAttribute('aria-hidden')).toBe('true');
      expect(stageChips[0]!.querySelector('.sr-only')?.textContent).toBe('（已通过）');
      expect(stageChips[1]!.querySelector('.sr-only')?.textContent).toBe('（返工中）');
      expect(stageChips[2]!.querySelector('.sr-only')?.textContent).toBe('（失败）');
      expect(stageChips[3]!.querySelector('.sr-only')?.textContent).toBe('（已跳过）');

      // Home jumps back to submit tab and moves activeElement
      await act(async () => {
        tabs[1]!.focus();
        dispatchKeyDown(tabs[1]!, 'Home');
      });
      expect(document.activeElement).toBe(tabs[0]);
      // End jumps back to history tab, then ArrowLeft back to submit tab
      await act(async () => {
        dispatchKeyDown(tabs[0]!, 'End');
      });
      expect(document.activeElement).toBe(tabs[1]);
      await act(async () => {
        dispatchKeyDown(tabs[1]!, 'ArrowLeft');
      });
      expect(document.activeElement).toBe(tabs[0]);

      // 2) BOTH radiogroups: 反馈类型 & 执行方式
      const kindGroup = container.querySelector<HTMLElement>(
        '[role="radiogroup"][aria-label="反馈类型"]',
      )!;
      const kindRadios = Array.from(kindGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
      expect(kindRadios.map((r) => r.tabIndex)).toEqual([0, -1]);
      expect(kindRadios.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false']);

      await act(async () => {
        kindRadios[0]!.focus();
        dispatchKeyDown(kindRadios[0]!, 'ArrowRight', { keyCode: 229 }); // IME ignored
      });
      expect(kindRadios[0]!.getAttribute('aria-checked')).toBe('true');

      await act(async () => {
        dispatchKeyDown(kindRadios[0]!, 'ArrowRight');
      });
      expect(kindRadios[1]!.getAttribute('aria-checked')).toBe('true');
      expect(kindRadios.map((r) => r.tabIndex)).toEqual([-1, 0]);
      expect(document.activeElement).toBe(kindRadios[1]);

      await act(async () => {
        dispatchKeyDown(kindRadios[1]!, 'Home');
      });
      expect(kindRadios[0]!.getAttribute('aria-checked')).toBe('true');
      expect(document.activeElement).toBe(kindRadios[0]);

      const modeGroup = container.querySelector<HTMLElement>(
        '[role="radiogroup"][aria-label="执行方式"]',
      )!;
      const modeRadios = Array.from(modeGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
      expect(modeRadios.map((r) => r.tabIndex)).toEqual([0, -1]);
      expect(modeRadios.map((r) => r.getAttribute('aria-checked'))).toEqual(['true', 'false']);

      await act(async () => {
        modeRadios[0]!.focus();
        dispatchKeyDown(modeRadios[0]!, 'End');
      });
      expect(modeRadios[1]!.getAttribute('aria-checked')).toBe('true');
      expect(modeRadios.map((r) => r.tabIndex)).toEqual([-1, 0]);
      expect(document.activeElement).toBe(modeRadios[1]);

      await act(async () => {
        dispatchKeyDown(modeRadios[1]!, 'ArrowUp');
      });
      expect(modeRadios[0]!.getAttribute('aria-checked')).toBe('true');
      expect(document.activeElement).toBe(modeRadios[0]);

      // 3) Radiogroups lock while submitting (disabled + keydown ignored)
      const textarea = container.querySelector<HTMLTextAreaElement>('#cc-feedback-msg-input')!;
      await act(async () => {
        setNativeValue(textarea, '提交锁定 radiogroup 测试');
      });
      await act(async () => {
        container.querySelector<HTMLButtonElement>('[data-testid="feedback-submit-btn"]')!.click();
      });
      expect(kindRadios.every((r) => r.disabled)).toBe(true);
      expect(modeRadios.every((r) => r.disabled)).toBe(true);
      await act(async () => {
        dispatchKeyDown(kindGroup, 'ArrowRight');
        dispatchKeyDown(modeGroup, 'End');
      });
      expect(kindRadios[0]!.getAttribute('aria-checked')).toBe('true');
      expect(modeRadios[0]!.getAttribute('aria-checked')).toBe('true');

      await act(async () => {
        submitDeferred.resolve({ feedback: ariaItem, delivery: 'dispatched' });
        await Promise.resolve();
      });
    });
  });

  /* ---------------------------------------------------------------------- */
  /* 5. .cc-feedback-* CSS & 6-Theme Contracts in theme.css (B2-B4, F5-F8)  */
  /* ---------------------------------------------------------------------- */
  describe('5. .cc-feedback-* CSS & 6-Theme Contracts in theme.css (B2, B3, B4, F5-F8)', () => {
    const cssPath = path.resolve(__dirname, '../../styles/theme.css');
    const themeCss = fs.readFileSync(cssPath, 'utf8');
    const feedbackMainStart = themeCss.indexOf(
      '/* ── Main-Page Floating Feedback Trigger & CC-AGENT Self-Optimization Modal ── */',
    );
    const round14Start = themeCss.indexOf(
      '/* Round 14: FeedbackFloatingButton & FeedbackModal Mobile, Coarse-Pointer & Soft-Keyboard Polish */',
    );
    const finalReducedMotionStart = themeCss.lastIndexOf(
      '@media (prefers-reduced-motion: reduce)',
    );
    const feedbackMainSlice = themeCss.slice(
      feedbackMainStart,
      themeCss.indexOf('/* ==========================================================================\n   Round 10', feedbackMainStart),
    );
    const round14Slice = themeCss.slice(round14Start, finalReducedMotionStart);
    const combinedFeedbackCss = `${feedbackMainSlice}\n${round14Slice}`;

    it('enforces B2 6-theme WCAG AA contrast rules and bans legacy raw purple/green/red literals across .cc-feedback-*', () => {
      expect(feedbackMainStart).toBeGreaterThan(-1);
      expect(round14Start).toBeGreaterThan(feedbackMainStart);

      // Dark non-monochrome uses readable 74% blue mix
      const darkNonMonoBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.cc-feedback-tab-pill\.is-active[\s\S]*?\{/,
      );
      expect(darkNonMonoBodies.length).toBeGreaterThan(0);
      expect(darkNonMonoBodies[0]).toContain('color: color-mix(in srgb, var(--blue) 74%, var(--ink))');

      // Dark monochrome keeps crisp var(--accent)
      const darkMonoBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /:root\[data-theme-preset='monochrome'\]:not\(\[data-theme='light'\]\)\s+\.cc-feedback-tab-pill\.is-active[\s\S]*?\{/,
      );
      expect(darkMonoBodies.length).toBeGreaterThan(0);
      expect(darkMonoBodies[0]).toContain('color: var(--accent)');

      // Light themes darken accent-solid (80%), amber (78%), green (80%), and red (80%, incl. armed clear link)
      const lightAccentBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\[data-theme='light'\]\s+\.cc-feedback-tab-pill\.is-active[\s\S]*?\{/,
      );
      expect(lightAccentBodies[0]).toContain(
        'color: color-mix(in srgb, var(--accent-solid) 80%, var(--ink))',
      );

      const lightAmberBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\[data-theme='light'\]\s+\.cc-feedback-tab-pill\.is-review[\s\S]*?\{/,
      );
      expect(lightAmberBodies[0]).toContain('color: color-mix(in srgb, var(--amber) 78%, var(--ink))');

      const lightGreenBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\[data-theme='light'\]\s+\.cc-feedback-stage-chip\.is-passed[\s\S]*?\{/,
      );
      expect(lightGreenBodies[0]).toContain('color: color-mix(in srgb, var(--green) 80%, var(--ink))');

      const lightRedBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\[data-theme='light'\]\s+\.cc-feedback-stage-chip\.is-failed[\s\S]*?\.cc-feedback-clear-link\.is-armed\s*\{/,
      );
      expect(lightRedBodies.length).toBeGreaterThan(0);
      expect(lightRedBodies[0]).toContain('color: color-mix(in srgb, var(--red) 80%, var(--ink))');

      // B2 hover specificity safety: .cc-feedback-clear-link.is-armed:hover:not(:disabled) uses 13% tint and does NOT re-declare color: var(--red)
      const armedHoverBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\.cc-feedback-clear-link\.is-armed:hover:not\(:disabled\)\s*\{/,
      );
      expect(armedHoverBodies).toHaveLength(1);
      expect(armedHoverBodies[0]).toContain('color-mix(in srgb, var(--red) 13%, var(--raised))');
      expect(armedHoverBodies[0]).not.toMatch(/\bcolor\s*:\s*var\(--red\)/);

      // Monochrome precision geometry: no backdrop blur on FAB, crisp radius-sm pills
      const monoFabBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\[data-theme-preset='monochrome'\]\s+\.cc-feedback-fab\s*\{/,
      );
      expect(monoFabBodies[0]).toContain('backdrop-filter: none');

      // Zero raw legacy purple/green/red colors anywhere in .cc-feedback-* rules
      expect(combinedFeedbackCss).not.toMatch(/#a855f7/i);
      expect(combinedFeedbackCss).not.toMatch(/#c084fc/i);
      expect(combinedFeedbackCss).not.toMatch(/#7c3aed/i);
      expect(combinedFeedbackCss).not.toMatch(/rgba\(\s*22,\s*163,\s*74/i);
      expect(combinedFeedbackCss).not.toMatch(/#16a34a/i);
      expect(combinedFeedbackCss).not.toMatch(/#dc2626/i);
    });

    it('enforces B3 --vvh/kb compaction, B4 thumb-remove outward hit area, FAB retreat/clearance, focus-visible, overflow guards, and reduced-motion ordering', () => {
      // Ordering: Round 14 tail block strictly precedes final @media (prefers-reduced-motion: reduce)
      expect(round14Start).toBeGreaterThan(feedbackMainStart);
      expect(finalReducedMotionStart).toBeGreaterThan(round14Start);

      // B3: Base modal card uses --vvh AND mobile/landscape-coarse block compacts backdrop, modal card & soft-kb header
      const baseModalBodies = extractCssRuleBodies(feedbackMainSlice, /\.cc-feedback-modal-card\s*\{/);
      expect(baseModalBodies[0]).toContain('var(--vvh, 100dvh)');

      const b3MediaBlocks = extractBalancedMediaBlocks(
        round14Slice,
        '@media (max-width: 860px), (max-height: 560px) and (pointer: coarse)',
      );
      expect(b3MediaBlocks).toHaveLength(1);
      expect(b3MediaBlocks[0]).toContain('.v3-modal-backdrop.cc-feedback-backdrop');
      expect(b3MediaBlocks[0]).toContain('var(--kb-inset, 0px)');
      expect(b3MediaBlocks[0]).toContain('.cc-feedback-modal-card');
      expect(b3MediaBlocks[0]).toContain('var(--vvh, 100dvh)');
      expect(b3MediaBlocks[0]).toContain("html[data-kb-open='1'] .cc-feedback-head-sub");
      expect(b3MediaBlocks[0]).toContain("html[data-kb-open='1'] .cc-feedback-textarea");

      // B4: .cc-feedback-thumb-card uses overflow: visible AND coarse ::after expands outward (-10px -10px -4px -4px)
      const thumbCardBodies = extractCssRuleBodies(feedbackMainSlice, /\.cc-feedback-thumb-card\s*\{/);
      expect(thumbCardBodies[0]).toContain('overflow: visible');

      const coarseBlocks = extractBalancedMediaBlocks(
        round14Slice,
        '@media (hover: none), (pointer: coarse)',
      );
      expect(coarseBlocks).toHaveLength(1);
      expect(coarseBlocks[0]).toContain('.cc-feedback-thumb-remove::after');
      expect(coarseBlocks[0]).toContain('inset: -10px -10px -4px -4px');

      // FAB retreat on body.v3-model-sheet-open & html[data-kb-open='1'] + <=1040px clearance
      const fabHideBodies = extractCssRuleBodies(
        feedbackMainSlice,
        /\.cc-feedback-fab\.is-hidden,[\s\S]*?body\.v3-model-sheet-open\s+\.cc-feedback-fab[\s\S]*?\{/,
      );
      expect(fabHideBodies.length).toBeGreaterThan(0);
      expect(feedbackMainSlice).toContain("html[data-kb-open='1'] .cc-feedback-fab");
      expect(feedbackMainSlice).toContain('body.v3-model-sheet-open .cc-feedback-fab');
      expect(fabHideBodies[0]).toContain('opacity: 0');
      expect(fabHideBodies[0]).toContain('visibility: hidden');
      expect(fabHideBodies[0]).toContain('pointer-events: none');

      const media1040Blocks = extractBalancedMediaBlocks(
        feedbackMainSlice,
        '@media (max-width: 1040px)',
      );
      expect(media1040Blocks).toHaveLength(1);
      expect(media1040Blocks[0]).toContain('.cc-feedback-fab');
      expect(media1040Blocks[0]).toContain('var(--composer-h, 112px)');

      // :focus-visible across all custom controls
      for (const selector of [
        '.cc-feedback-fab:focus-visible',
        '.cc-feedback-tab:focus-visible',
        '.cc-feedback-clear-link:focus-visible',
        '.cc-feedback-kind-btn:focus-visible',
        '.cc-feedback-mode-btn:focus-visible',
        '.cc-feedback-dropzone:focus-visible',
        '.cc-feedback-thumb-remove:focus-visible',
        '.cc-feedback-filter-pill:focus-visible',
        '.cc-feedback-diff-console-link:focus-visible',
        '.cc-feedback-context-toggle:has(input:focus-visible)',
        '.cc-feedback-thumb-preview:focus-visible',
        '.cc-feedback-mini-thumb:focus-visible',
      ]) {
        expect(feedbackMainSlice).toContain(selector);
      }

      // Scroll containment, file-chip nowrap, and 320px-safe thumb-grid minmax
      const bodyRule = extractCssRuleBodies(feedbackMainSlice, /\.cc-feedback-body\s*\{/)[0]!;
      const diffPatchRule = extractCssRuleBodies(
        feedbackMainSlice,
        /\.cc-feedback-diff-patch\s*\{/,
      )[0]!;
      const fileChipRule = extractCssRuleBodies(
        feedbackMainSlice,
        /\.cc-feedback-file-chip\s*\{/,
      )[0]!;
      const thumbGridRule = extractCssRuleBodies(
        feedbackMainSlice,
        /\.cc-feedback-thumb-grid\s*\{/,
      )[0]!;
      expect(bodyRule).toContain('overscroll-behavior: contain');
      expect(diffPatchRule).toContain('overscroll-behavior: contain');
      expect(fileChipRule).toContain('white-space: nowrap');
      expect(thumbGridRule).toContain('minmax(min(132px, 100%), 1fr)');
    });
  });
});
