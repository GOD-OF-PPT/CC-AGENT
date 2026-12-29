// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CcAgentSelfOptimizationStatus } from '../../../lib/api';
import * as mobileTouch from '../../../lib/mobileTouch';
import { useCopyFeedback, type CopyFeedbackState } from '../../../lib/shortcuts';
import {
  SelfOptOnboardingCard,
  type SelfOptOnboardingCardProps,
} from '../../automations/selfopt/SelfOptOnboardingCard';
import {
  SelfOptPolicyAndModels,
  type SelfOptPolicyAndModelsProps,
} from '../../automations/selfopt/SelfOptPolicyAndModels';
import { EMPTY_SELF_OPT_BUSY } from '../../automations/selfopt/types';
import { MAX_PREVIEW_CHARS, TextPreviewModal, type TextPreviewTarget } from './TextPreviewModal';
import { WorkingStatusRow } from './WorkingStatusRow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW_ISO = '2026-12-28T15:00:00.000Z';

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
    if (origWidthDesc) Object.defineProperty(window, 'innerWidth', origWidthDesc);
    if (origHeightDesc) Object.defineProperty(window, 'innerHeight', origHeightDesc);
    if (origMatchMediaDesc) Object.defineProperty(window, 'matchMedia', origMatchMediaDesc);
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

function dispatchKeyDown(
  target: EventTarget,
  key: string,
  opts: {
    keyCode?: number;
    isComposing?: boolean;
    shiftKey?: boolean;
  } = {},
): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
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

function dispatchPointerEvent(
  target: EventTarget,
  type: 'pointerdown' | 'pointercancel',
  pointerType = 'mouse',
): Event {
  const ev =
    typeof PointerEvent !== 'undefined'
      ? new PointerEvent(type, { bubbles: true, cancelable: true, pointerType })
      : Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true }), {
          pointerType,
        });
  target.dispatchEvent(ev);
  return ev;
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

function stripBalancedMediaBlocks(css: string, mediaPrelude: string): string {
  let out = '';
  let cursor = 0;
  while (cursor < css.length) {
    const start = css.indexOf(mediaPrelude, cursor);
    if (start === -1) {
      out += css.slice(cursor);
      break;
    }
    const openBrace = css.indexOf('{', start + mediaPrelude.length);
    if (openBrace === -1) {
      out += css.slice(cursor);
      break;
    }
    const between = css.slice(start + mediaPrelude.length, openBrace).trim();
    if (between.length > 0) {
      out += css.slice(cursor, start + mediaPrelude.length);
      cursor = start + mediaPrelude.length;
      continue;
    }
    out += css.slice(cursor, start);
    let depth = 1;
    let i = openBrace + 1;
    while (i < css.length && depth > 0) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') depth -= 1;
      i += 1;
    }
    cursor = i;
  }
  return out;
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

function makeBaseSelfOpt(
  overrides: Partial<CcAgentSelfOptimizationStatus> = {},
): CcAgentSelfOptimizationStatus {
  return {
    provisioned: true,
    project: {
      id: 'proj_cc',
      hostId: 'host_mac',
      hostName: 'MacBook-Pro',
      hostOnline: true,
      name: 'CC-AGENT',
      repoPath: '/repos/CC-AGENT',
    },
    task: {
      id: 't-evo-1',
      projectId: 'proj_cc',
      hostId: 'host_mac',
      hostName: 'MacBook-Pro',
      hostOnline: true,
      title: 'CC-AGENT 问题反馈与自优化管家',
      status: 'idle',
      harness: 'codex',
      channelId: null,
      channelName: null,
      model: 'gpt-5.4',
      effort: 'high',
      effectiveHarness: 'codex',
      effectiveChannelId: null,
      effectiveModel: 'gpt-5.4',
      effectiveEffort: 'high',
      hasStagedSwitch: false,
      pinnedAt: NOW_ISO,
      updatedAt: NOW_ISO,
    },
    automation: {
      id: 'auto_1',
      name: 'CC-AGENT 6 维巡检',
      cronExpr: '0 */6 * * *',
      timezone: 'Asia/Shanghai',
      enabled: true,
      runCount: 3,
      lastRunAt: NOW_ISO,
      lastRunStatus: 'woken',
      lastRunNote: 'ok',
    },
    rotationChain: {
      fallbackExecutors: [],
      autoPoolFallbackEnabled: true,
      slots: [],
      effectiveNext: null,
    },
    recentRuns: [],
    nextAuditDimension: {
      index: 0,
      slug: 'ui-ux',
      title: '显性界面交互',
      focusHint: 'UI',
    },
    auditDimensions: [
      { index: 0, slug: 'ui-ux', title: '显性界面交互', focusHint: 'UI', isNext: true },
    ],
    projectLearningCounts: { applied: 1, proposed: 0, archived: 0, total: 1 },
    foundationDependency: {
      active: true,
      personaStyleCount: 1,
      expressionDefectCount: 1,
      defectGuardrailCount: 1,
      portableSkillCount: 1,
      totalFoundationCount: 4,
      pendingCcAgentFrictionCount: 0,
    },
    recentSignals: {
      errorCount: 0,
      failedTaskCount: 0,
      userCorrectionCount: 0,
      boundaryOmissionCount: 0,
      acceptanceRejectionCount: 0,
    },
    projectConfig: {
      projectId: 'proj_cc',
      projectName: 'CC-AGENT',
      hostId: 'host_mac',
      hostOnline: true,
      enabled: true,
      residentTaskId: 't-evo-1',
      automationId: 'auto_1',
      cronExpr: '0 */6 * * *',
      executionMode: 'isolated_worktree',
      disposalPolicy: 'review_card',
      uiDisposalPolicy: 'review_card',
      pipelineMode: 'multi_agent_6role',
      syncRemoteBeforeRun: true,
      primaryExecutor: {
        hostId: 'host_mac',
        harness: 'codex',
        channelId: null,
        model: 'gpt-5.4',
        effort: 'high',
      },
      fallbackExecutors: [],
      roleExecutors: {},
      autoPoolFallbackEnabled: true,
      verifyCommands: ['pnpm lint:invariants'],
      invariants: {
        coChangePairs: [],
        forbiddenPatterns: [],
        budget: { maxTouchedFiles: 5, maxNetAdditions: 400 },
      },
      hotspotSummary: {
        commitsAnalyzed: 10,
        topDirectories: [],
        topFiles: [],
        synthesizedAt: null,
      },
      failureBlacklistCount: 0,
      rotationCursor: 0,
      lastSynthesizedAt: null,
      updatedAt: NOW_ISO,
    },
    featureTree: null,
    optimizationRuns: [],
    optimizationFindings: [],
    findingsSummary: {
      total: 0,
      open: 0,
      inProgress: 0,
      resolved: 0,
      dismissed: 0,
      openBySurface: { ui_ux: 0, cloud: 0, host: 0, tests: 0, boundary: 0 },
      openBySeverity: { high: 0, medium: 0, low: 0 },
      openPoisonedCount: 0,
    },
    managedProjects: [],
    ...overrides,
  };
}

function makePolicyAndModelsProps(
  overrides: Partial<SelfOptPolicyAndModelsProps> = {},
): SelfOptPolicyAndModelsProps {
  return {
    selfOptStatus: makeBaseSelfOpt(),
    foundationStatus: null,
    projectName: 'CC-AGENT',
    activeProjectId: 'proj_cc',
    isResidentProject: true,
    hostOffline: false,
    busyScopes: { ...EMPTY_SELF_OPT_BUSY },
    optExecSelectValue: 'host:host_mac::builtin:codex',
    optExecOptions: [
      { value: 'host:host_mac::builtin:codex', label: 'Codex', group: 'MacBook-Pro' },
    ],
    optModelValue: 'gpt-5.4',
    optModelOptions: [{ value: 'gpt-5.4', label: 'gpt-5.4' }],
    optEffortValue: 'high',
    optEffortOptions: [
      { value: 'low', label: '低' },
      { value: 'high', label: '高' },
    ],
    singleFixedEffort: false,
    effectiveCatalogs: [],
    channelById: new Map(),
    effectiveOptHostId: 'host_mac',
    renderRotationChain: () => null,
    onUpdateDisposalPolicy: vi.fn(),
    onUpdateUiDisposalPolicy: vi.fn(),
    onToggleProjectEnabled: vi.fn(),
    onSynthesizeBench: vi.fn(),
    onSelectExecutorRaw: vi.fn(),
    onSelectModel: vi.fn(),
    onSelectEffort: vi.fn(),
    onSyncLiveModels: vi.fn(),
    onSaveRoleExecutors: vi.fn().mockResolvedValue(undefined),
    onRoleDraftDirtyChange: vi.fn(),
    onOpenFoundationTab: vi.fn(),
    ...overrides,
  };
}

function makeOnboardingProps(
  overrides: Partial<SelfOptOnboardingCardProps> = {},
): SelfOptOnboardingCardProps {
  return {
    projectName: 'CC-AGENT',
    hostName: 'MacBook-Pro',
    hostOffline: false,
    projectOptions: [
      { value: 'proj_cc', label: 'CC-AGENT (MacBook-Pro)' },
      { value: 'proj_pay', label: 'payments-service (MacBook-Pro)' },
    ],
    selectedProjectId: 'proj_cc',
    disposalPolicy: 'review_card',
    busyInit: false,
    busyDiscovery: false,
    busyPolicy: false,
    onSelectProject: vi.fn(),
    onChangeDisposalPolicy: vi.fn(),
    onBootstrapAndEnable: vi.fn(),
    onRunReadonlyDiscovery: vi.fn(),
    onOpenAdvancedWorkspace: vi.fn(),
    ...overrides,
  };
}

describe('Round 20 — TextPreviewModal, WorkingStatusRow, useCopyFeedback & SelfOpt Policy/Onboarding Boundaries', () => {
  const activeRoots: Root[] = [];
  const cleanups: Array<() => void> = [];

  const mountRoot = (el: HTMLElement): Root => {
    const root = createRoot(el);
    activeRoots.push(root);
    return root;
  };

  const registerCleanup = (fn: () => void): void => {
    cleanups.push(fn);
  };

  beforeEach(() => {
    document.body.innerHTML = '';
    document.body.className = '';
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
  });

  afterEach(() => {
    while (activeRoots.length > 0) {
      const root = activeRoots.pop()!;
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
    document.documentElement.removeAttribute('data-overlay-open');
    document.documentElement.removeAttribute('data-kb-open');
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // =========================================================================
  // 1. useCopyFeedback (shortcuts.ts)
  // =========================================================================
  describe('1. useCopyFeedback boundaries (shortcuts.ts)', () => {
    interface CopyProbeApi {
      state: CopyFeedbackState;
      copy: (text: string) => Promise<boolean>;
      reset: () => void;
    }

    function mountCopyProbe(resetMs = 1600, strict = true) {
      let api!: CopyProbeApi;
      function Probe() {
        const fb = useCopyFeedback(resetMs);
        api = fb;
        return <div data-testid="copy-state">{fb.state}</div>;
      }
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      act(() => {
        root.render(strict ? <StrictMode><Probe /></StrictMode> : <Probe />);
      });
      return {
        container,
        root,
        getApi: () => api,
        getStateText: () => container.querySelector('[data-testid="copy-state"]')?.textContent,
      };
    }

    it('1. recovers mountedRef cleanly under React 19 <StrictMode>, blocks rapid synchronous overlapping double-calls, and auto-resets ok state', async () => {
      vi.useFakeTimers();
      const firstDeferred = createDeferred<boolean>();
      const copySpy = vi
        .spyOn(mobileTouch, 'copyTextToClipboard')
        .mockImplementationOnce(() => firstDeferred.promise);

      const probe = mountCopyProbe(1600, true);
      expect(probe.getStateText()).toBe('idle');

      // Fire two overlapping synchronous calls before the first settles
      let p1!: Promise<boolean>;
      let p2!: Promise<boolean>;
      act(() => {
        p1 = probe.getApi().copy('first-payload');
        p2 = probe.getApi().copy('overlapping-second-payload');
      });

      expect(copySpy).toHaveBeenCalledTimes(1);
      expect(copySpy).toHaveBeenCalledWith('first-payload');
      await expect(p2).resolves.toBe(false);

      // Resolve first copy -> StrictMode mountedRef is true so state transitions to 'ok'
      firstDeferred.resolve(true);
      await flushMicrotasks();
      await expect(p1).resolves.toBe(true);
      expect(probe.getStateText()).toBe('ok');

      // Resets cleanly after resetMs (1600ms)
      act(() => {
        vi.advanceTimersByTime(1599);
      });
      expect(probe.getStateText()).toBe('ok');
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(probe.getStateText()).toBe('idle');
    });

    it('2. handles clipboard rejection with 3200ms fail reset floor and invalidates stale in-flight copies on reset() without unlocking newer copies', async () => {
      vi.useFakeTimers();

      // Part A: clipboard rejection sets 'fail' and holds for at least 3200ms even when resetMs=1600
      const copySpy = vi
        .spyOn(mobileTouch, 'copyTextToClipboard')
        .mockRejectedValueOnce(new Error('NotAllowedError'));

      const probe = mountCopyProbe(1600, true);

      let failRes!: Promise<boolean>;
      act(() => {
        failRes = probe.getApi().copy('denied-text');
      });
      await flushMicrotasks();
      await expect(failRes).resolves.toBe(false);
      expect(probe.getStateText()).toBe('fail');

      act(() => {
        vi.advanceTimersByTime(1600);
      });
      expect(probe.getStateText()).toBe('fail');
      act(() => {
        vi.advanceTimersByTime(1599);
      });
      expect(probe.getStateText()).toBe('fail');
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(probe.getStateText()).toBe('idle');

      // Part B: reset() mid-copy invalidates stale seq so settling #1 neither overwrites #2 state nor unlocks #2 lock
      const staleDeferred = createDeferred<boolean>();
      const newerDeferred = createDeferred<boolean>();
      copySpy
        .mockImplementationOnce(() => staleDeferred.promise)
        .mockImplementationOnce(() => newerDeferred.promise);

      let pStale!: Promise<boolean>;
      let pNewer!: Promise<boolean>;
      let pBlocked!: Promise<boolean>;

      act(() => {
        pStale = probe.getApi().copy('stale-copy-1');
      });
      act(() => {
        probe.getApi().reset();
      });
      act(() => {
        pNewer = probe.getApi().copy('newer-copy-2');
      });

      // Settle stale copy #1 as failure while #2 is still in flight
      staleDeferred.resolve(false);
      await flushMicrotasks();
      await expect(pStale).resolves.toBe(false);
      expect(probe.getStateText()).toBe('idle');

      // Copy #2's copyingRef lock MUST still be held (stale #1 finally must NOT release it!)
      act(() => {
        pBlocked = probe.getApi().copy('should-be-blocked-3');
      });
      await expect(pBlocked).resolves.toBe(false);
      expect(copySpy).toHaveBeenCalledTimes(3); // 1 fail + 1 stale + 1 newer (3rd blocked!)

      // Now settle newer copy #2 -> transitions to 'ok' cleanly
      newerDeferred.resolve(true);
      await flushMicrotasks();
      await expect(pNewer).resolves.toBe(true);
      expect(probe.getStateText()).toBe('ok');
    });

    it('3. clears pending timers and suppresses post-unmount state updates cleanly with zero React warnings', async () => {
      vi.useFakeTimers();
      const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const inFlight = createDeferred<boolean>();
      const copySpy = vi
        .spyOn(mobileTouch, 'copyTextToClipboard')
        .mockImplementationOnce(() => inFlight.promise)
        .mockResolvedValueOnce(true);

      // Case A: unmount while clipboard promise is still in flight
      const probeA = mountCopyProbe(1600, true);
      act(() => {
        void probeA.getApi().copy('mid-flight-unmount');
      });
      act(() => {
        probeA.root.unmount();
      });
      inFlight.resolve(true);
      await flushMicrotasks();
      expect(vi.getTimerCount()).toBe(0);

      // Case B: unmount while auto-reset timeout is active
      const probeB = mountCopyProbe(1600, true);
      act(() => {
        void probeB.getApi().copy('timer-active-unmount');
      });
      await flushMicrotasks();
      expect(probeB.getStateText()).toBe('ok');
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        probeB.root.unmount();
      });
      expect(vi.getTimerCount()).toBe(0);
      act(() => {
        vi.advanceTimersByTime(5000);
      });

      expect(copySpy).toHaveBeenCalledTimes(2);
      expect(consoleErrSpy).not.toHaveBeenCalled();
    });
  });

  // =========================================================================
  // 2. TextPreviewModal.tsx boundaries
  // =========================================================================
  describe('2. TextPreviewModal.tsx boundaries', () => {
    it('4. places safe initial focus on .v3-modal-close-btn (not onInsertInline), wires ARIA landmarks + focusable <pre>, honors Escape + IME guard, and supports useBackDismiss returning true', () => {
      registerCleanup(mockViewport(375, 'coarse'));
      let rafSeq = 0;
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
        cb(0);
        return ++rafSeq;
      });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const container = document.createElement('div');
      document.body.appendChild(container);
      const triggerBtn = document.createElement('button');
      triggerBtn.type = 'button';
      triggerBtn.textContent = '打开预览';
      container.appendChild(triggerBtn);
      triggerBtn.focus();
      expect(document.activeElement).toBe(triggerBtn);

      const modalHost = document.createElement('div');
      container.appendChild(modalHost);
      const root = mountRoot(modalHost);
      const onClose = vi.fn();
      const onInsertInline = vi.fn();

      const target: TextPreviewTarget = {
        name: 'diff-summary.txt',
        content: 'line 1\nline 2',
        onInsertInline,
      };

      act(() => {
        root.render(<TextPreviewModal target={target} onClose={onClose} />);
      });

      // Safe initial focus lands on .v3-modal-close-btn (never mutating 转为正文插入)
      const dialog = document.body.querySelector<HTMLElement>('.v3-text-modal[role="dialog"]')!;
      expect(dialog).toBeTruthy();
      expect(dialog.getAttribute('aria-modal')).toBe('true');

      const closeBtn = dialog.querySelector<HTMLButtonElement>('.v3-modal-close-btn')!;
      expect(closeBtn).toBeTruthy();
      expect(document.activeElement).toBe(closeBtn);
      expect(onInsertInline).not.toHaveBeenCalled();

      // aria-labelledby points to <h2 class="mono v3-text-modal-title">
      const labelledBy = dialog.getAttribute('aria-labelledby');
      expect(labelledBy).toBeTruthy();
      const titleEl = document.getElementById(labelledBy!);
      expect(titleEl?.tagName).toBe('H2');
      expect(titleEl?.classList.contains('mono')).toBe(true);
      expect(titleEl?.classList.contains('v3-text-modal-title')).toBe(true);

      // <pre> is keyboard focusable with semantic aria-label
      const pre = dialog.querySelector<HTMLPreElement>('pre.v3-text-modal-pre')!;
      expect(pre.tabIndex).toBe(0);
      expect(pre.getAttribute('aria-label')).toBe('预览正文内容');

      // IME Escape (isComposing / keyCode 229) must NOT close
      act(() => {
        dispatchKeyDown(window, 'Escape', { isComposing: true });
        dispatchKeyDown(window, 'Escape', { keyCode: 229 });
      });
      expect(onClose).not.toHaveBeenCalled();

      // Normal Escape closes cleanly
      act(() => {
        dispatchKeyDown(window, 'Escape');
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Mobile Android back gesture (useBackDismiss): callback returns true -> invokes onClose once and pops stack
      onClose.mockClear();
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      // Because callback returned true (not false), a second popstate must NOT re-trigger the already-popped entry
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Closing modal restores focus back to trigger button
      act(() => {
        root.render(<TextPreviewModal target={null} onClose={onClose} />);
      });
      expect(document.activeElement).toBe(triggerBtn);
    });

    it('5. guards backdrop dismissal against drag-selection release while allowing internal-click reset, pointercancel reset, and direct backdrop click (B4)', () => {
      registerCleanup(mockViewport(1280, 'fine'));
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);
      const onClose = vi.fn();

      act(() => {
        root.render(
          <TextPreviewModal
            target={{ name: 'selection.log', content: 'selectable log line 1\nselectable log line 2' }}
            onClose={onClose}
          />,
        );
      });

      const backdrop = document.body.querySelector<HTMLDivElement>('.v3-text-modal-backdrop')!;
      const pre = document.body.querySelector<HTMLPreElement>('.v3-text-modal-pre')!;
      const wrapBtn = document.body.querySelector<HTMLButtonElement>('.v3-text-modal-wrap-btn')!;

      // Case A: drag-select starting inside <pre> and releasing on backdrop must NOT close
      act(() => {
        dispatchPointerEvent(pre, 'pointerdown');
        backdrop.click();
      });
      expect(onClose).not.toHaveBeenCalled();

      // Case B: pointerdown + click on internal modal button resets pointerDownOnBackdropRef -> subsequent synthetic backdrop.click() DOES close
      act(() => {
        dispatchPointerEvent(wrapBtn, 'pointerdown');
        wrapBtn.click();
      });
      expect(onClose).not.toHaveBeenCalled();
      act(() => {
        backdrop.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Case C: pointerdown inside <pre> followed by pointercancel resets ref -> subsequent synthetic backdrop.click() DOES close
      onClose.mockClear();
      act(() => {
        dispatchPointerEvent(pre, 'pointerdown');
        dispatchPointerEvent(backdrop, 'pointercancel');
        backdrop.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Case D: direct pointerdown on backdrop + click on backdrop closes modal
      onClose.mockClear();
      act(() => {
        dispatchPointerEvent(backdrop, 'pointerdown');
        backdrop.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('6. caps displayed <pre> at MAX_PREVIEW_CHARS (128,000) with 展开全部 while Copy & 转为正文插入 always operate on full 140,000-char content', async () => {
      expect(MAX_PREVIEW_CHARS).toBe(128_000);
      registerCleanup(mockViewport(1280, 'fine'));
      const writtenTexts: string[] = [];
      registerCleanup(
        mockClipboard({
          isSecureContext: true,
          writeText: async (txt) => {
            writtenTexts.push(txt);
          },
        }),
      );

      const fullContent = `${'A'.repeat(128_000)}TAIL_MARKER_${'B'.repeat(11_988)}`;
      expect(fullContent.length).toBe(140_000);

      let insertedSnapshot = '';
      const onClose = vi.fn();
      const target: TextPreviewTarget = {
        name: 'huge-dump.log',
        content: fullContent,
        onInsertInline: () => {
          insertedSnapshot = target.content;
        },
      };

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<TextPreviewModal target={target} onClose={onClose} />);
      });

      const pre = document.body.querySelector<HTMLPreElement>('.v3-text-modal-pre')!;
      const truncBar = document.body.querySelector<HTMLDivElement>('.v3-text-modal-truncation-bar')!;
      expect(truncBar).toBeTruthy();
      expect(pre.textContent?.length).toBe(128_000);
      expect(pre.textContent).not.toContain('TAIL_MARKER_');

      // Copy while capped MUST copy FULL 140,000-char target.content
      const copyBtn = document.body.querySelector<HTMLButtonElement>('.v3-text-modal-copy-btn')!;
      act(() => {
        copyBtn.click();
      });
      await flushMicrotasks();
      expect(writtenTexts).toHaveLength(1);
      expect(writtenTexts[0]!.length).toBe(140_000);
      expect(writtenTexts[0]).toContain('TAIL_MARKER_');

      // 展开全部 reveals complete 140,000-char content and removes truncation bar
      const expandBtn = Array.from(truncBar.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('展开全部'),
      )!;
      expect(expandBtn).toBeTruthy();
      act(() => {
        expandBtn.click();
      });
      expect(document.body.querySelector('.v3-text-modal-truncation-bar')).toBeNull();
      expect(pre.textContent?.length).toBe(140_000);
      expect(pre.textContent).toContain('TAIL_MARKER_');

      // Fresh capped modal: 转为正文插入 operates on full content without requiring expansion
      const target2: TextPreviewTarget = {
        name: 'huge-dump-2.log',
        content: fullContent,
        onInsertInline: () => {
          insertedSnapshot = target2.content;
        },
      };
      act(() => {
        root.render(<TextPreviewModal target={target2} onClose={onClose} />);
      });
      expect(document.body.querySelector('.v3-text-modal-truncation-bar')).toBeTruthy();
      const insertBtn = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('.v3-text-modal-actions button'),
      ).find((b) => b.textContent?.includes('转为正文插入'))!;
      act(() => {
        insertBtn.click();
      });
      expect(insertedSnapshot.length).toBe(140_000);
      expect(insertedSnapshot).toContain('TAIL_MARKER_');
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('7. resets copyFb, showFullContent, softWrap, and insertedRef on target switch; blocks double-firing onInsertInline; toggles soft-wrap aria-pressed & .is-nowrap', async () => {
      registerCleanup(mockViewport(1280, 'fine'));
      registerCleanup(
        mockClipboard({
          isSecureContext: true,
          writeText: async () => {},
        }),
      );

      const bigA = `${'X'.repeat(130_000)}`;
      const bigB = `${'Y'.repeat(130_000)}`;
      const onInsertA = vi.fn();
      const onInsertB = vi.fn();
      const onClose = vi.fn();

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <TextPreviewModal
            target={{ name: 'a.txt', content: bigA, onInsertInline: onInsertA }}
            onClose={onClose}
          />,
        );
      });

      const getCopyBtn = () =>
        document.body.querySelector<HTMLButtonElement>('.v3-text-modal-copy-btn')!;
      const getWrapBtn = () =>
        document.body.querySelector<HTMLButtonElement>('.v3-text-modal-wrap-btn')!;
      const getPre = () => document.body.querySelector<HTMLPreElement>('.v3-text-modal-pre')!;
      const getInsertBtn = () =>
        Array.from(
          document.body.querySelectorAll<HTMLButtonElement>('.v3-text-modal-actions button'),
        ).find((b) => b.textContent?.includes('转为正文插入'))!;

      // 1. Copy succeeds -> .is-ok
      act(() => {
        getCopyBtn().click();
      });
      await flushMicrotasks();
      expect(getCopyBtn().classList.contains('is-ok')).toBe(true);

      // 2. Expand full content on Attachment A
      const expandBtnA = document.body.querySelector<HTMLButtonElement>(
        '.v3-text-modal-truncation-bar button',
      )!;
      act(() => {
        expandBtnA.click();
      });
      expect(document.body.querySelector('.v3-text-modal-truncation-bar')).toBeNull();
      expect(getPre().textContent?.length).toBe(130_000);

      // 3. Soft-wrap toggle: 自动换行 -> 原始折行 (aria-pressed false + .is-nowrap on <pre>)
      expect(getWrapBtn().textContent).toBe('自动换行');
      expect(getWrapBtn().getAttribute('aria-pressed')).toBe('true');
      expect(getPre().classList.contains('is-nowrap')).toBe(false);
      act(() => {
        getWrapBtn().click();
      });
      expect(getWrapBtn().textContent).toBe('原始折行');
      expect(getWrapBtn().getAttribute('aria-pressed')).toBe('false');
      expect(getPre().classList.contains('is-nowrap')).toBe(true);

      // 4. Rapid double-click on 转为正文插入 fires onInsertA & onClose only ONCE (synchronous insertedRef)
      act(() => {
        getInsertBtn().click();
        getInsertBtn().click();
      });
      expect(onInsertA).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);

      // 5. Switch target to Attachment B -> resets .is-ok, showFullContent, softWrap, and insertedRef immediately
      onClose.mockClear();
      act(() => {
        root.render(
          <TextPreviewModal
            target={{ name: 'b.txt', content: bigB, onInsertInline: onInsertB }}
            onClose={onClose}
          />,
        );
      });

      expect(getCopyBtn().classList.contains('is-ok')).toBe(false);
      expect(getCopyBtn().textContent).toBe('复制全文');
      expect(document.body.querySelector('.v3-text-modal-truncation-bar')).toBeTruthy();
      expect(getPre().textContent?.length).toBe(MAX_PREVIEW_CHARS);
      expect(getWrapBtn().textContent).toBe('自动换行');
      expect(getWrapBtn().getAttribute('aria-pressed')).toBe('true');
      expect(getPre().classList.contains('is-nowrap')).toBe(false);

      // insertedRef was reset for Attachment B -> first click works, second rapid click is blocked
      act(() => {
        getInsertBtn().click();
        getInsertBtn().click();
      });
      expect(onInsertB).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('8. wraps disabled Copy for empty content in <DisabledHint> (zero dead data-tip) and announces copy ok/fail via polite live region', async () => {
      vi.useFakeTimers();
      registerCleanup(mockViewport(1280, 'fine'));

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Part A: Empty content -> disabled Copy wrapped in <DisabledHint>, ZERO dead data-tip on button
      act(() => {
        root.render(
          <TextPreviewModal target={{ name: 'empty.txt', content: '' }} onClose={() => {}} />,
        );
      });

      const emptyPre = document.body.querySelector<HTMLPreElement>('.v3-text-modal-pre')!;
      expect(emptyPre.textContent).toBe('（空文本）');

      const disabledCopyBtn = document.body.querySelector<HTMLButtonElement>(
        '.v3-text-modal-copy-btn',
      )!;
      expect(disabledCopyBtn.disabled).toBe(true);
      expect(disabledCopyBtn.hasAttribute('data-tip')).toBe(false);

      const hintWrap = disabledCopyBtn.closest<HTMLElement>('.cc-disabled-hint-wrap')!;
      expect(hintWrap).toBeTruthy();
      expect(hintWrap.getAttribute('data-tip')).toBe('当前文本为空，无可复制内容');

      // Part B: Non-empty truncated content -> ok & fail transitions announce via .cc-sr-only[role="status"][aria-live="polite"]
      const copySpy = vi
        .spyOn(mobileTouch, 'copyTextToClipboard')
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      act(() => {
        root.render(
          <TextPreviewModal
            target={{ name: 'partial.txt', content: 'hello preview', truncated: true }}
            onClose={() => {}}
          />,
        );
      });

      expect(document.body.querySelector('.v3-text-modal-note')).toBeTruthy();
      const copyBtn = document.body.querySelector<HTMLButtonElement>('.v3-text-modal-copy-btn')!;
      const liveRegion = document.body.querySelector<HTMLSpanElement>(
        '.v3-text-modal .cc-sr-only[role="status"][aria-live="polite"]',
      )!;
      expect(copyBtn.disabled).toBe(false);
      expect(copyBtn.textContent).toBe('复制预览内容');
      expect(liveRegion).toBeTruthy();
      expect(liveRegion.textContent).toBe('');

      // Success
      act(() => {
        copyBtn.click();
      });
      await flushMicrotasks();
      expect(copyBtn.classList.contains('is-ok')).toBe(true);
      expect(copyBtn.classList.contains('is-fail')).toBe(false);
      expect(copyBtn.textContent).toBe('已复制');
      expect(liveRegion.textContent).toBe('已复制完整预览文本');

      // Wait for ok reset (1600ms), then trigger failure
      act(() => {
        vi.advanceTimersByTime(1600);
      });
      expect(copyBtn.classList.contains('is-ok')).toBe(false);
      expect(liveRegion.textContent).toBe('');

      act(() => {
        copyBtn.click();
      });
      await flushMicrotasks();
      expect(copyBtn.classList.contains('is-fail')).toBe(true);
      expect(copyBtn.textContent).toBe('复制失败');
      expect(liveRegion.textContent).toBe('复制预览文本失败，请检查剪贴板权限');
      expect(copySpy).toHaveBeenCalledTimes(2);
    });
  });

  // =========================================================================
  // 3. WorkingStatusRow.tsx boundaries
  // =========================================================================
  describe('3. WorkingStatusRow.tsx boundaries', () => {
    it('9. paints mid-turn turnStartedAt (00:47) immediately with zero 00:00 flash and resets fallback timer to 00:00 (not 02:00) on Turn 2 after idle gap', () => {
      vi.useFakeTimers();
      const t0 = new Date('2026-12-28T15:00:00.000Z').getTime();
      vi.setSystemTime(t0);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const getElapsed = () => {
        const timeEl = container.querySelector<HTMLElement>('time.v3-working-timer');
        return timeEl?.querySelector('span:not(.cc-sr-only)')?.textContent ?? null;
      };

      // Mount mid-turn 47s after turnStartedAt -> immediately renders 00:47 (never 00:00)
      const started47sAgo = new Date(t0 - 47_000).toISOString();
      act(() => {
        root.render(<WorkingStatusRow isRunning={true} turnStartedAt={started47sAgo} />);
      });
      expect(getElapsed()).toBe('00:47');

      act(() => {
        vi.advanceTimersByTime(3_000);
      });
      expect(getElapsed()).toBe('00:50');

      // Turn 1 finishes -> unmounts DOM and clears interval
      act(() => {
        root.render(<WorkingStatusRow isRunning={false} turnStartedAt={started47sAgo} />);
      });
      expect(container.querySelector('.v3-working-status')).toBeNull();
      expect(vi.getTimerCount()).toBe(0);

      // Advance system clock 2 minutes while idle
      act(() => {
        vi.advanceTimersByTime(120_000);
      });

      // Turn 2 starts without turnStartedAt -> MUST start cleanly at 00:00 (NOT 02:00!)
      act(() => {
        root.render(<WorkingStatusRow isRunning={true} turnStartedAt={null} />);
      });
      expect(getElapsed()).toBe('00:00');

      act(() => {
        vi.advanceTimersByTime(1_000);
      });
      expect(getElapsed()).toBe('00:01');
      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(getElapsed()).toBe('00:03');
    });

    it('10. gracefully falls back on invalid turnStartedAt and clears interval cleanly on stop and unmount', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-28T15:00:00.000Z'));
      const clearIntervalSpy = vi.spyOn(window, 'clearInterval');

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(<WorkingStatusRow isRunning={true} turnStartedAt="invalid-date-string" />);
      });
      const elapsedSpan = () =>
        container.querySelector<HTMLElement>('time.v3-working-timer span:not(.cc-sr-only)')
          ?.textContent;

      expect(elapsedSpan()).toBe('00:00');
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(2_000);
      });
      expect(elapsedSpan()).toBe('00:02');

      // Unmount clears interval completely
      act(() => {
        root.unmount();
      });
      expect(clearIntervalSpy).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('11. enforces strict A11y semantics: no outer role="status", single polite atomic headline status, semantic <time> + .cc-sr-only, and conditional title on truncation', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Part A: Short single-line reasoning (fullText.length <= headline.length) -> title omitted
      act(() => {
        root.render(
          <WorkingStatusRow
            isRunning={true}
            latestReasoningText="正在检查测试套件"
            liveTps={null}
          />,
        );
      });

      const outer = container.querySelector<HTMLDivElement>('.v3-working-status')!;
      expect(outer.getAttribute('role')).toBeNull();
      expect(outer.getAttribute('aria-live')).toBeNull();

      const statusNodes = Array.from(container.querySelectorAll<HTMLElement>('[role="status"]'));
      expect(statusNodes).toHaveLength(1);
      const headline = statusNodes[0]!;
      expect(headline.classList.contains('v3-working-headline')).toBe(true);
      expect(headline.getAttribute('aria-live')).toBe('polite');
      expect(headline.getAttribute('aria-atomic')).toBe('true');
      expect(headline.textContent).toBe('正在检查测试套件');
      expect(headline.getAttribute('title')).toBeNull();

      const tpsEl = container.querySelector<HTMLSpanElement>('.v3-working-tps')!;
      expect(tpsEl.getAttribute('aria-live')).toBe('off');
      expect(tpsEl.classList.contains('is-waiting')).toBe(true);

      const timeEl = container.querySelector<HTMLElement>('time.v3-working-timer.mono')!;
      expect(timeEl).toBeTruthy();
      const srPrefix = timeEl.querySelector<HTMLSpanElement>('.cc-sr-only')!;
      expect(srPrefix.textContent).toBe('已耗时 ');

      // Part B: Multi-line / truncated reasoning (fullText.length > headline.length) + streaming TPS -> title present
      const longReasoning = `**阶段一** 先读取整个配置文件并核对路由。\n\n**阶段二** ${'深入分析边界行为与回归覆盖范围 '.repeat(25)}`;
      act(() => {
        root.render(
          <WorkingStatusRow
            isRunning={true}
            latestReasoningText={longReasoning}
            liveTps={{
              modelKey: 'codex::native::gpt-5.4',
              harness: 'codex',
              model: 'gpt-5.4',
              channelId: null,
              phase: 'streaming',
              currentTps: 62.4,
              peakTps: 68.0,
              averageTps: 60.1,
              effectiveTps: 58.2,
              outputTokens: 320,
              exactTokens: true,
              activeDecodeMs: 5120,
              ttftMs: 420,
              updatedAtMs: Date.now(),
            }}
          />,
        );
      });

      const updatedHeadline = container.querySelector<HTMLSpanElement>('.v3-working-headline')!;
      const expectedTitle = longReasoning.trim().slice(0, 400);
      expect(updatedHeadline.getAttribute('title')).toBe(expectedTitle);
      expect(container.querySelector('.v3-working-tps.is-streaming')?.textContent).toContain(
        '62.4 tok/s',
      );
    });
  });

  // =========================================================================
  // 4. SelfOptPolicyAndModels.tsx boundaries
  // =========================================================================
  describe('4. SelfOptPolicyAndModels.tsx boundaries', () => {
    it('12. renders neutral null-config badges (待加载配置/未配置/待加载), wraps disabled actions in <DisabledHint> (zero dead data-tip), and reflects boolean aria-pressed when loaded', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const nullConfigStatus = makeBaseSelfOpt({ projectConfig: null });
      act(() => {
        root.render(
          <SelfOptPolicyAndModels
            {...makePolicyAndModelsProps({
              selfOptStatus: nullConfigStatus,
              hostOffline: true,
            })}
          />,
        );
      });

      const badges = Array.from(container.querySelectorAll<HTMLSpanElement>('.cc-badge'));
      const badgeTexts = badges.map((b) => b.textContent);
      expect(badgeTexts).toContain('定时自优化：待加载配置');
      expect(badgeTexts).toContain('合入策略：未配置');
      expect(badgeTexts.some((t) => t?.includes('已开启'))).toBe(false);
      // Both neutral null-config badges MUST NOT carry .cc-badge-green
      const scheduleBadge = badges.find((b) => b.textContent === '定时自优化：待加载配置')!;
      const policyBadge = badges.find((b) => b.textContent === '合入策略：未配置')!;
      expect(scheduleBadge.classList.contains('cc-badge-green')).toBe(false);
      expect(policyBadge.classList.contains('cc-badge-green')).toBe(false);

      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        )!;

      const toggleBtn = findBtn('本项目自优化：待加载');
      expect(toggleBtn.disabled).toBe(true);
      expect(toggleBtn.getAttribute('aria-pressed')).toBeNull();
      expect(toggleBtn.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '项目自优化配置尚未加载，请先初始化或刷新状态',
      );

      const synthBtn = findBtn('合成热力图与不变量');
      expect(synthBtn.disabled).toBe(true);
      expect(synthBtn.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toContain(
        '宿主机当前离线',
      );

      // Zero dead data-tip on any disabled <button>
      const disabledBtns = Array.from(
        container.querySelectorAll<HTMLButtonElement>('button:disabled'),
      );
      expect(disabledBtns.length).toBeGreaterThanOrEqual(2);
      for (const btn of disabledBtns) {
        expect(btn.hasAttribute('data-tip')).toBe(false);
      }

      // Loaded projectConfig: aria-pressed accurately reflects enabled true -> false
      const enabledStatus = makeBaseSelfOpt();
      act(() => {
        root.render(
          <SelfOptPolicyAndModels
            {...makePolicyAndModelsProps({ selfOptStatus: enabledStatus, hostOffline: false })}
          />,
        );
      });
      const enabledToggle = findBtn('本项目自优化：已开启');
      expect(enabledToggle.disabled).toBe(false);
      expect(enabledToggle.getAttribute('aria-pressed')).toBe('true');

      const pausedStatus = makeBaseSelfOpt({
        projectConfig: { ...enabledStatus.projectConfig!, enabled: false },
      });
      act(() => {
        root.render(
          <SelfOptPolicyAndModels
            {...makePolicyAndModelsProps({ selfOptStatus: pausedStatus, hostOffline: false })}
          />,
        );
      });
      const pausedToggle = findBtn('本项目自优化：已暂停');
      expect(pausedToggle.disabled).toBe(false);
      expect(pausedToggle.getAttribute('aria-pressed')).toBe('false');
    });

    it('13. enforces B1 runGuardedAction: blocks same-tick double-click, releases void callbacks via 0ms macrotask (zero deadlock), holds async Promise until settled, and invalidates stale seq across project switch', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const onSynthesizeBench = vi.fn(() => undefined);
      const onToggleProjectEnabled = vi.fn(() => undefined);
      const deferredA = createDeferred<void>();
      const deferredB = createDeferred<void>();
      let syncCallIdx = 0;
      const onSyncLiveModels = vi.fn(() => {
        syncCallIdx += 1;
        if (syncCallIdx === 1) return deferredA.promise;
        if (syncCallIdx === 2) return deferredB.promise;
        return undefined;
      });

      const renderPanel = (overrides: Partial<SelfOptPolicyAndModelsProps> = {}) => {
        act(() => {
          root.render(
            <SelfOptPolicyAndModels
              {...makePolicyAndModelsProps({
                onSynthesizeBench,
                onToggleProjectEnabled,
                onSyncLiveModels,
                ...overrides,
              })}
            />,
          );
        });
      };

      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        )!;

      renderPanel();

      // Part A: Void callback same-tick double-click fires once, then releases via 0ms macrotask when busy stays false
      const synthBtn = findBtn('合成热力图与不变量');
      act(() => {
        synthBtn.click();
        synthBtn.click();
      });
      expect(onSynthesizeBench).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(0);
      });
      act(() => {
        synthBtn.click();
      });
      expect(onSynthesizeBench).toHaveBeenCalledTimes(2);

      // Part B: Void callback when busyScopes.policySave turns truthy before 0ms tick keeps lock until busy clears
      const toggleBtn = findBtn('本项目自优化：已开启');
      act(() => {
        toggleBtn.click();
      });
      expect(onToggleProjectEnabled).toHaveBeenCalledTimes(1);
      renderPanel({ busyScopes: { ...EMPTY_SELF_OPT_BUSY, policySave: 'toggle-proj-opt' } });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      // Once policySave returns to null, guard resets cleanly
      renderPanel({ busyScopes: { ...EMPTY_SELF_OPT_BUSY, policySave: null } });
      act(() => {
        findBtn('本项目自优化：已开启').click();
      });
      expect(onToggleProjectEnabled).toHaveBeenCalledTimes(2);

      // Part C: Async Promise lock + cross-project switch invalidating stale seq
      const syncBtn = findBtn('刷新实时模型');
      act(() => {
        syncBtn.click();
        syncBtn.click();
      });
      expect(onSyncLiveModels).toHaveBeenCalledTimes(1);

      // Still locked across 0ms macrotask while deferredA is pending
      act(() => {
        vi.advanceTimersByTime(0);
        syncBtn.click();
      });
      expect(onSyncLiveModels).toHaveBeenCalledTimes(1);

      // Switch activeProjectId -> resets guard and increments seq; start Project B's async sync
      renderPanel({ activeProjectId: 'proj_pay', projectName: 'payments-service' });
      act(() => {
        findBtn('刷新实时模型').click();
      });
      expect(onSyncLiveModels).toHaveBeenCalledTimes(2);

      // Stale deferredA settles -> MUST NOT unlock Project B's in-flight sync!
      deferredA.resolve();
      await flushMicrotasks();
      act(() => {
        findBtn('刷新实时模型').click();
      });
      expect(onSyncLiveModels).toHaveBeenCalledTimes(2);

      // Now settle deferredB -> unlocks cleanly for a 3rd invocation
      deferredB.reject(new Error('transient sync error'));
      await flushMicrotasks();
      act(() => {
        findBtn('刷新实时模型').click();
      });
      expect(onSyncLiveModels).toHaveBeenCalledTimes(3);
    });

    it('14. renders Card B visible .cc-so-field-labels, disables empty Model StudioSelect with placeholder + <DisabledHint>, and shows polite role="status" saving cue during primaryModel busy', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      act(() => {
        root.render(
          <SelfOptPolicyAndModels
            {...makePolicyAndModelsProps({
              optModelValue: '',
              optModelOptions: [],
              singleFixedEffort: true,
              busyScopes: { ...EMPTY_SELF_OPT_BUSY, primaryModel: false },
            })}
          />,
        );
      });

      const fieldLabels = Array.from(
        container.querySelectorAll<HTMLSpanElement>('.cc-so-field-label'),
      ).map((el) => el.textContent);
      expect(fieldLabels).toEqual(
        expect.arrayContaining(['执行器 / 主机', '主模型', '思考档位']),
      );

      const modelTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="选择 CC-AGENT 自优化管家模型"]',
      )!;
      expect(modelTrigger.disabled).toBe(true);
      expect(modelTrigger.textContent).toContain('暂无可用模型，请先刷新实时模型');
      expect(modelTrigger.hasAttribute('data-tip')).toBe(false);
      expect(modelTrigger.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '当前执行器暂无可用模型，请先点击「刷新实时模型」',
      );

      const effortTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="选择 CC-AGENT 自优化管家思考档位"]',
      )!;
      expect(effortTrigger.disabled).toBe(true);
      expect(effortTrigger.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '当前模型仅支持单一固定思考档位',
      );

      expect(container.querySelector('.cc-so-inline-status[role="status"]')).toBeNull();

      // primaryModel busy renders polite role="status" live cue
      act(() => {
        root.render(
          <SelfOptPolicyAndModels
            {...makePolicyAndModelsProps({
              optModelValue: 'gpt-5.4',
              optModelOptions: [{ value: 'gpt-5.4', label: 'gpt-5.4' }],
              busyScopes: { ...EMPTY_SELF_OPT_BUSY, primaryModel: true },
            })}
          />,
        );
      });

      const liveStatus = container.querySelector<HTMLDivElement>(
        '.cc-so-inline-status[role="status"][aria-live="polite"]',
      )!;
      expect(liveStatus).toBeTruthy();
      expect(liveStatus.textContent).toBe('正在保存主模型配置…');
    });
  });

  // =========================================================================
  // 5. SelfOptOnboardingCard.tsx boundaries
  // =========================================================================
  describe('5. SelfOptOnboardingCard.tsx boundaries', () => {
    it('15. renders cold-start offline amber <Banner>, semantic <ol>/<li>, empty/offline <DisabledHint> wrappers (zero dead data-tip), aria-busy, and polite live status during anyBusy', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      // Part A: Empty projectOptions + no selectedProjectId + hostOffline
      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              hostOffline: true,
              projectOptions: [],
              selectedProjectId: '',
            })}
          />,
        );
      });

      const card = container.querySelector<HTMLDivElement>('[data-testid="self-opt-onboarding"]')!;
      expect(card.getAttribute('aria-busy')).toBeNull();

      const amberBanner = container.querySelector<HTMLDivElement>('.cc-banner.cc-banner-amber')!;
      expect(amberBanner).toBeTruthy();
      expect(amberBanner.getAttribute('role')).toBe('status');
      expect(amberBanner.textContent).toContain('MacBook-Pro');
      expect(amberBanner.textContent).toContain('当前离线');

      const stepsOl = container.querySelector<HTMLOListElement>('ol.cc-so-onboarding-steps')!;
      expect(stepsOl).toBeTruthy();
      expect(stepsOl.querySelectorAll('li.cc-so-onboarding-step')).toHaveLength(3);

      // Step 1 disabled with empty placeholder + DisabledHint
      const step1Select = container.querySelector<HTMLButtonElement>(
        'button[aria-label="选择自优化目标项目"]',
      )!;
      expect(step1Select.disabled).toBe(true);
      expect(step1Select.textContent).toContain('暂无可用仓库，请先添加项目');
      expect(step1Select.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '暂无可用仓库，请先在工作台添加托管项目',
      );

      // Step 2 disabled with DisabledHint
      const step2Select = container.querySelector<HTMLButtonElement>(
        'button[aria-label="选择项目自优化合入策略"]',
      )!;
      expect(step2Select.disabled).toBe(true);
      expect(step2Select.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '请先在第 1 步选择目标仓库',
      );

      // Step 3 both CTAs disabled with !selectedProjectId reason & zero dead data-tip on buttons
      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        )!;
      const initBtn = findBtn('立即初始化常驻会话并启用');
      const discBtn = findBtn('先只读全仓扫描入池（不改代码）');
      expect(initBtn.disabled).toBe(true);
      expect(discBtn.disabled).toBe(true);
      expect(initBtn.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '请先在第 1 步选择目标仓库',
      );
      expect(discBtn.closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip')).toBe(
        '请先在第 1 步选择目标仓库',
      );

      for (const btn of Array.from(container.querySelectorAll<HTMLButtonElement>('button:disabled'))) {
        expect(btn.hasAttribute('data-tip')).toBe(false);
      }

      // Part B: Selected project + hostOffline -> Step 3 CTAs explain host offline reason
      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              hostOffline: true,
              selectedProjectId: 'proj_cc',
            })}
          />,
        );
      });
      expect(
        findBtn('立即初始化常驻会话并启用').closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip'),
      ).toBe('宿主机离线，上线后可一键初始化常驻自优化管家');
      expect(
        findBtn('先只读全仓扫描入池（不改代码）').closest('.cc-disabled-hint-wrap')?.getAttribute('data-tip'),
      ).toBe('宿主机离线，暂不可执行全仓只读扫描');

      // Part C: anyBusy -> aria-busy="true" + polite role="status" live region
      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              hostOffline: false,
              busyInit: true,
            })}
          />,
        );
      });
      expect(card.getAttribute('aria-busy')).toBe('true');
      const statusEl = container.querySelector<HTMLDivElement>(
        '.cc-so-inline-status[role="status"][aria-live="polite"]',
      )!;
      expect(statusEl).toBeTruthy();
      expect(statusEl.textContent).toBe('正在初始化常驻自优化会话并同步配置…');

      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              hostOffline: false,
              busyDiscovery: true,
            })}
          />,
        );
      });
      expect(
        container.querySelector('.cc-so-inline-status[role="status"]')?.textContent,
      ).toBe('正在执行全仓只读扫描并将发现写入问题池…');
    });

    it('16. enforces B2 shared actionInFlightRef across both Step 3 CTAs: blocks double-click & cross-CTA same-tick click, releases void callbacks via 0ms macrotask, and resets on selectedProjectId or anyBusy transition', async () => {
      vi.useFakeTimers();
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      const onBootstrapAndEnable = vi.fn(() => undefined as unknown as void);
      const onRunReadonlyDiscovery = vi.fn(() => undefined as unknown as void);

      const renderCard = (overrides: Partial<SelfOptOnboardingCardProps> = {}) => {
        act(() => {
          root.render(
            <SelfOptOnboardingCard
              {...makeOnboardingProps({
                onBootstrapAndEnable,
                onRunReadonlyDiscovery,
                ...overrides,
              })}
            />,
          );
        });
      };

      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        )!;

      renderCard();

      // Part A: Rapid same-tick double-click on CTA 1 fires once
      act(() => {
        const cta1 = findBtn('立即初始化常驻会话并启用');
        cta1.click();
        cta1.click();
      });
      expect(onBootstrapAndEnable).toHaveBeenCalledTimes(1);

      // Void callback releases via 0ms macrotask when anyBusy stays false (ZERO permanent deadlock!)
      act(() => {
        vi.advanceTimersByTime(0);
      });

      // Part B: Same-tick cross-CTA click (CTA 1 + CTA 2) fires ONLY CTA 1 (shared actionInFlightRef mutex)
      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
        findBtn('先只读全仓扫描入池（不改代码）').click();
      });
      expect(onBootstrapAndEnable).toHaveBeenCalledTimes(2);
      expect(onRunReadonlyDiscovery).toHaveBeenCalledTimes(0);

      // After 0ms macrotask release, CTA 2 works cleanly too (zero deadlock on either CTA)
      act(() => {
        vi.advanceTimersByTime(0);
      });
      act(() => {
        findBtn('先只读全仓扫描入池（不改代码）').click();
      });
      expect(onRunReadonlyDiscovery).toHaveBeenCalledTimes(1);

      // Part C: anyBusy true -> false resets shared lock cleanly
      act(() => {
        vi.advanceTimersByTime(0);
      });
      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
      });
      expect(onBootstrapAndEnable).toHaveBeenCalledTimes(3);
      renderCard({ busyInit: true });
      act(() => {
        vi.advanceTimersByTime(0);
      });
      renderCard({ busyInit: false });
      act(() => {
        findBtn('先只读全仓扫描入池（不改代码）').click();
      });
      expect(onRunReadonlyDiscovery).toHaveBeenCalledTimes(2);

      // Part D: Async Promise hold + selectedProjectId switch resets guard & invalidates stale seq
      act(() => {
        vi.advanceTimersByTime(0);
      });
      const deferredA = createDeferred<void>();
      const deferredB = createDeferred<void>();
      const asyncInit = vi.fn(() => deferredA.promise);
      const asyncDisc = vi.fn(() => deferredB.promise);
      renderCard({
        selectedProjectId: 'proj_cc',
        onBootstrapAndEnable: asyncInit,
        onRunReadonlyDiscovery: asyncDisc,
      });

      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
      });
      expect(asyncInit).toHaveBeenCalledTimes(1);
      // Still locked across 0ms macrotask while deferredA is pending
      act(() => {
        vi.advanceTimersByTime(0);
        findBtn('先只读全仓扫描入池（不改代码）').click();
      });
      expect(asyncDisc).toHaveBeenCalledTimes(0);

      // Switching selectedProjectId resets lock immediately -> CTA 2 on proj_pay starts deferredB
      renderCard({
        selectedProjectId: 'proj_pay',
        projectName: 'payments-service',
        onBootstrapAndEnable: asyncInit,
        onRunReadonlyDiscovery: asyncDisc,
      });
      act(() => {
        findBtn('先只读全仓扫描入池（不改代码）').click();
      });
      expect(asyncDisc).toHaveBeenCalledTimes(1);

      // Stale deferredA resolves -> MUST NOT unlock proj_pay's active deferredB lock!
      deferredA.resolve();
      await flushMicrotasks();
      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
      });
      expect(asyncInit).toHaveBeenCalledTimes(1);

      // Settling deferredB unlocks cleanly
      deferredB.resolve();
      await flushMicrotasks();
      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
      });
      expect(asyncInit).toHaveBeenCalledTimes(2);
    });

    it('17. recovers immediately from synchronous CTA throws without deadlock, announces busyPolicy status, and keeps advanced console escape hatch clickable while offline', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = mountRoot(container);

      let attempts = 0;
      const flakyInit = vi.fn(() => {
        attempts += 1;
        if (attempts === 1) throw new Error('sync preflight error');
      });
      const onOpenAdvancedWorkspace = vi.fn();

      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              onBootstrapAndEnable: flakyInit,
              onOpenAdvancedWorkspace,
            })}
          />,
        );
      });

      const findBtn = (text: string) =>
        Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          b.textContent?.includes(text),
        )!;

      // Synchronous throw releases actionInFlightRef immediately (same-tick retry works cleanly)
      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
      });
      expect(flakyInit).toHaveBeenCalledTimes(1);
      act(() => {
        findBtn('立即初始化常驻会话并启用').click();
      });
      expect(flakyInit).toHaveBeenCalledTimes(2);

      // busyPolicy live cue + aria-busy="true"
      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              busyPolicy: true,
              onOpenAdvancedWorkspace,
            })}
          />,
        );
      });
      const card = container.querySelector<HTMLDivElement>('[data-testid="self-opt-onboarding"]')!;
      expect(card.getAttribute('aria-busy')).toBe('true');
      expect(container.querySelector('.cc-so-inline-status[role="status"]')?.textContent).toBe(
        '正在保存项目自优化合入策略…',
      );

      // Offline & empty projectOptions still keeps "展开完整高级控制台 →" escape hatch clickable
      act(() => {
        root.render(
          <SelfOptOnboardingCard
            {...makeOnboardingProps({
              hostOffline: true,
              projectOptions: [],
              selectedProjectId: '',
              onOpenAdvancedWorkspace,
            })}
          />,
        );
      });
      const advBtn = findBtn('展开完整高级控制台');
      expect(advBtn.disabled).toBe(false);
      act(() => {
        advBtn.click();
      });
      expect(onOpenAdvancedWorkspace).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // 6. Static CSS & 6-Theme WCAG AA Hygiene (self-optimize.css + theme.css)
  // =========================================================================
  describe('6. Static CSS & 6-Theme WCAG AA Hygiene (self-optimize.css + theme.css)', () => {
    const selfOptCss = fs
      .readFileSync(path.resolve(__dirname, '../../automations/self-optimize.css'), 'utf8')
      .replace(/\r\n/g, '\n');
    const themeCss = fs
      .readFileSync(path.resolve(__dirname, '../../../styles/theme.css'), 'utf8')
      .replace(/\r\n/g, '\n');

    it('18. verifies self-optimize.css hex-free 6-theme AA overrides (incl. N1), Monochrome 4-8px radii, onboarding layout, N2 coarse heights, 360px compaction, and static invariants', () => {
      // Hex-free & zero forbidden legacy tokens
      expect(selfOptCss).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(selfOptCss).not.toMatch(/var\(--panel\b/);
      expect(selfOptCss).not.toContain('--shadow-sm');
      expect(selfOptCss).not.toContain('--shadow-md');
      expect(selfOptCss).not.toMatch(/rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0?\.22\s*\)/);

      // 6-Theme WCAG AA semantic badge/banner overrides (Light + Dark + N1 Dark non-mono blue 76% & purple 82%)
      expect(selfOptCss).toMatch(
        /:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-badge-amber,\s*:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-banner-amber\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--amber\)\s*68%,\s*var\(--ink\)\);/,
      );
      expect(selfOptCss).toMatch(
        /:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-badge-green,\s*:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-banner-green\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--green\)\s*76%,\s*var\(--ink\)\);/,
      );
      expect(selfOptCss).toMatch(
        /:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-badge-red,\s*:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-banner-error\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--red\)\s*78%,\s*var\(--ink\)\);/,
      );
      expect(selfOptCss).toMatch(
        /:root\[data-theme='light'\]\s+\.cc-so-root\s+\.cc-badge-blue\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--blue\)\s*80%,\s*var\(--ink\)\);/,
      );
      expect(selfOptCss).toMatch(
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.cc-so-root\s+\.cc-badge-blue\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--blue\)\s*76%,\s*var\(--ink\)\);/,
      );
      expect(selfOptCss).toMatch(
        /:root:not\(\[data-theme='light'\]\):not\(\[data-theme-preset='monochrome'\]\)\s+\.cc-so-root\s+\.cc-badge-purple\s*\{\s*color:\s*color-mix\(in srgb,\s*var\(--purple\)\s*82%,\s*var\(--ink\)\);/,
      );

      // Monochrome 4-8px precision radii
      expect(selfOptCss).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.cc-so-onboarding[\s\S]*?\{\s*border-radius:\s*8px;\s*\}/,
      );
      expect(selfOptCss).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.cc-so-panel[\s\S]*?\.cc-so-onboarding-step[\s\S]*?\{\s*border-radius:\s*6px;\s*\}/,
      );
      expect(selfOptCss).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.cc-so-root\s+\.cc-badge,\s*\[data-theme-preset='monochrome'\]\s+\.cc-so-stat-chip\s*\{\s*border-radius:\s*4px;\s*\}/,
      );

      // Onboarding responsive grid & wrapping buttons
      const stepsBodies = extractCssRuleBodies(selfOptCss, /\.cc-so-onboarding-steps\s*\{/);
      expect(stepsBodies).toHaveLength(1);
      expect(stepsBodies[0]).toContain(
        'grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));',
      );
      const stepBtnBodies = extractCssRuleBodies(selfOptCss, /\.cc-so-onboarding-step\s+\.cc-btn\s*\{/);
      expect(stepBtnBodies.some((b) => b.includes('white-space: normal;') && b.includes('width: 100%;'))).toBe(
        true,
      );

      // All :hover rules strictly gated inside @media (hover: hover)
      const hoverBlocks = extractBalancedMediaBlocks(selfOptCss, '@media (hover: hover)');
      expect(hoverBlocks.length).toBeGreaterThan(0);
      const outsideHover = stripBalancedMediaBlocks(selfOptCss, '@media (hover: hover)');
      expect(outsideHover).not.toContain(':hover');

      // Exact block counts & cascade order (640px < coarse < 360px)
      const coarseBlocks = extractBalancedMediaBlocks(
        selfOptCss,
        '@media (hover: none), (pointer: coarse)',
      );
      expect(coarseBlocks).toHaveLength(1);
      expect(extractBalancedMediaBlocks(selfOptCss, '@media (max-height: 540px)')).toHaveLength(1);

      const idx640 = selfOptCss.indexOf('@media (max-width: 640px)');
      const idxCoarse = selfOptCss.indexOf('@media (hover: none), (pointer: coarse)');
      const idx360 = selfOptCss.indexOf('@media (max-width: 360px)');
      expect(idx640).toBeGreaterThan(-1);
      expect(idxCoarse).toBeGreaterThan(idx640);
      expect(idx360).toBeGreaterThan(idxCoarse);

      // N2: coarse .cc-btn.cc-btn-sm 40px while preserving 44px split & onboarding buttons
      const coarseCss = coarseBlocks[0]!;
      expect(coarseCss).toMatch(
        /\.cc-so-root\s+\.cc-btn\.cc-btn-sm:where\(:not\(\.cc-so-split-main\):not\(\.cc-so-split-caret\)\)\s*\{[^}]*min-height:\s*40px;[^}]*height:\s*auto;/s,
      );
      expect(coarseCss).toMatch(
        /\.cc-so-root\s+\.cc-so-split-main,\s*\.cc-so-root\s+\.cc-so-split-caret\s*\{[^}]*min-height:\s*44px;/s,
      );
      expect(coarseCss).toMatch(
        /\.cc-so-root\s+\.cc-so-onboarding-step\s+\.cc-btn\s*\{[^}]*min-height:\s*44px;/s,
      );

      // 360px onboarding compaction
      const max360Blocks = extractBalancedMediaBlocks(selfOptCss, '@media (max-width: 360px)');
      expect(max360Blocks).toHaveLength(1);
      expect(max360Blocks[0]).toMatch(
        /\.cc-so-onboarding,\s*\.cc-so-onboarding-step\s*\{[^}]*padding:\s*8px;/s,
      );
    });

    it('19. verifies theme.css zero rgba(52,211,153,0.30), Round 20 placement & non-colliding media preludes, B3 .v3-working-tps ellipsis clamp, Monochrome tokens/radii, and final reduced-motion block', () => {
      // Zero hardcoded rgba(52, 211, 153, 0.30) anywhere in theme.css
      expect(themeCss).not.toMatch(/rgba\(\s*52\s*,\s*211\s*,\s*153\s*,\s*0?\.30?\s*\)/);
      expect(themeCss).toMatch(
        /\.v3-working-tps\.is-streaming\s*\{[^}]*border-color:\s*color-mix\(in srgb,\s*var\(--green\)\s*32%,\s*transparent\);/s,
      );

      // Round 20 strictly between Round 19 and single final @media (prefers-reduced-motion: reduce)
      const r19Start = themeCss.indexOf(
        '/* ─── Round 19: AppShell, WorkspaceInspectorDock, ErrorBoundary & IconFirst ─── */',
      );
      const r20Start = themeCss.indexOf(
        '/* ─── Round 20: TextPreviewModal, WorkingStatusRow & SelfOpt Policy/Onboarding ─── */',
      );
      const finalReducedStart = themeCss.lastIndexOf('@media (prefers-reduced-motion: reduce)');
      expect(r19Start).toBeGreaterThan(-1);
      expect(r20Start).toBeGreaterThan(r19Start);
      expect(finalReducedStart).toBeGreaterThan(r20Start);

      const r20Block = themeCss.slice(r20Start, finalReducedStart);
      const finalReducedTail = themeCss.slice(finalReducedStart);

      // Zero #hex colors in Round 20 + final reduced-motion tail; every :hover in Round 20 inside @media (hover: hover)
      expect(r20Block).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(finalReducedTail).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      const r20OutsideHover = stripBalancedMediaBlocks(r20Block, '@media (hover: hover)');
      expect(r20OutsideHover).not.toContain(':hover');

      // Non-colliding media preludes (no collision with legacy @media (hover: none), (pointer: coarse) or @media (max-width: 640px))
      expect(r20Block).not.toContain('@media (hover: none), (pointer: coarse)');
      expect(r20Block).not.toMatch(/@media\s*\(max-width:\s*640px\)\s*\{/);

      const coarseR20 = extractBalancedMediaBlocks(
        r20Block,
        '@media screen and (pointer: coarse), screen and (hover: none)',
      );
      expect(coarseR20).toHaveLength(1);
      expect(coarseR20[0]).toMatch(
        /\.v3-text-modal-actions\s+\.cc-btn,\s*\.v3-text-modal-truncation-bar\s+\.cc-btn\s*\{[^}]*min-height:\s*40px !important;/s,
      );
      expect(coarseR20[0]).toMatch(
        /\.v3-text-modal-actions\s+\.v3-modal-close-btn\s*\{[^}]*min-width:\s*44px !important;[^}]*min-height:\s*44px !important;/s,
      );

      const compactModalR20 = extractBalancedMediaBlocks(
        r20Block,
        '@media (pointer: coarse) and (max-height: 560px), (max-width: 860px)',
      );
      expect(compactModalR20).toHaveLength(1);
      expect(compactModalR20[0]).toContain('.v3-text-modal');

      // B3: @media (max-width: 520px) .v3-working-tps single-line ellipsis clamp with 20px left indent
      const max520R20 = extractBalancedMediaBlocks(r20Block, '@media (max-width: 520px)');
      expect(max520R20).toHaveLength(1);
      expect(max520R20[0]).toMatch(
        /\.v3-working-tps\s*\{[^}]*margin-left:\s*20px;[^}]*max-width:\s*calc\(100% - 20px\);[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;/s,
      );

      // Monochrome --mono-shimmer-base & single-integer 4px/8px radii
      expect(r20Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-working-headline\s*\{\s*--mono-shimmer-base:\s*var\(--dim\);\s*\}/,
      );
      expect(r20Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-text-modal\s*\{\s*border-radius:\s*8px;\s*\}/,
      );
      expect(r20Block).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-working-tps,\s*\[data-theme-preset='monochrome'\]\s+\.v3-text-modal-copy-btn,\s*\[data-theme-preset='monochrome'\]\s+\.v3-text-modal-wrap-btn\s*\{\s*border-radius:\s*4px;\s*\}/,
      );

      // Final single @media (prefers-reduced-motion: reduce) block at EOF
      const finalReducedBlocks = extractBalancedMediaBlocks(
        finalReducedTail,
        '@media (prefers-reduced-motion: reduce)',
      );
      expect(finalReducedBlocks).toHaveLength(1);
      const reducedBody = finalReducedBlocks[0]!;
      expect(reducedBody).toContain('animation-duration: 0.01ms !important;');
      expect(reducedBody).toMatch(
        /\[data-theme-preset='monochrome'\]\s+\.v3-working-headline\s*\{[^}]*background:\s*none;[^}]*color:\s*var\(--dim\);/s,
      );
      expect(reducedBody).toMatch(
        /\.v3-spinner\s*\{\s*border-color:\s*color-mix\(in srgb,\s*var\(--accent\)\s*45%,\s*var\(--line\)\);\s*\}/,
      );
    });
  });
});
