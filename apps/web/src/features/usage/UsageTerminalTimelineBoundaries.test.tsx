// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createWSFrame, type WSFrame } from '@cc-agent/protocol';
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  tasksApi,
  usageApi,
  type HostItem,
  type ModelPricingCatalogResponse,
  type ProjectItem,
  type TaskItem,
  type TaskTimelineResponse,
  type UsageAnalyticsResponse,
} from '../../lib/api';
import type { ThemePreset } from '../../lib/theme';
import { useModalFocus } from '../../lib/useModalFocus';
import type { CloudWSClient, WsPhaseSnapshot } from '../../lib/ws';
import { TerminalView, resolveXtermTheme } from '../terminal/TerminalView';
import { TaskTimelinePage } from '../timeline/TaskTimelinePage';
import { UsageAnalyticsPage } from './UsageAnalyticsPage';

vi.mock('@xterm/xterm', () => {
  return {
    Terminal: class MockTerminal {
      cols = 80;
      rows = 24;
      options: { theme?: unknown } = {};
      buffer = { active: { length: 0, viewportY: 0, baseY: 0, getLine: () => null } };
      constructor(opts?: { theme?: unknown }) {
        if (opts?.theme) this.options.theme = opts.theme;
      }
      loadAddon() {}
      open(el: HTMLElement) {
        const xtermRoot = document.createElement('div');
        xtermRoot.className = 'xterm';
        const helper = document.createElement('textarea');
        helper.className = 'xterm-helper-textarea';
        xtermRoot.appendChild(helper);
        el.appendChild(xtermRoot);
      }
      onData() {
        return { dispose() {} };
      }
      reset() {}
      writeln() {}
      write() {}
      clear() {}
      focus() {}
      scrollToBottom() {}
      getSelection() {
        return '';
      }
      dispose() {}
    },
  };
});

vi.mock('@xterm/addon-fit', () => {
  return {
    FitAddon: class MockFitAddon {
      fit() {}
    },
  };
});

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushRaf(frames = 2) {
  for (let i = 0; i < frames; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
  }
}

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, val: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, val);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function setViewportWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: width,
  });
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  expect(clean).toMatch(/^[0-9a-fA-F]{6}$/);
  return [
    Number.parseInt(clean.slice(0, 2), 16) / 255,
    Number.parseInt(clean.slice(2, 4), 16) / 255,
    Number.parseInt(clean.slice(4, 6), 16) / 255,
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) =>
    c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function wcagContrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const [lighter, darker] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (lighter + 0.05) / (darker + 0.05);
}

interface MockWsHandle {
  ws: CloudWSClient;
  sentFrames: WSFrame[];
  emitFrame: (frame: WSFrame) => void;
  setConnected: (connected: boolean) => void;
}

function createMockWs(initialConnected = true): MockWsHandle {
  let connected = initialConnected;
  const sentFrames: WSFrame[] = [];
  const frameListeners = new Set<(frame: WSFrame) => void>();
  const phaseListeners = new Set<(snap: WsPhaseSnapshot) => void>();

  const snapshot = (): WsPhaseSnapshot => ({
    connected,
    phase: connected ? 'connected' : 'offline',
    rttMs: connected ? 12 : null,
    attempt: 0,
    degraded: !connected,
  });

  const wsObj = {
    getSnapshot: () => snapshot(),
    onPhaseChange: (cb: (snap: WsPhaseSnapshot) => void) => {
      phaseListeners.add(cb);
      cb(snapshot());
      return () => {
        phaseListeners.delete(cb);
      };
    },
    onFrame: (cb: (frame: WSFrame) => void) => {
      frameListeners.add(cb);
      return () => {
        frameListeners.delete(cb);
      };
    },
    send: (frame: WSFrame) => {
      if (!connected) return false;
      sentFrames.push(frame);
      return true;
    },
  };

  return {
    ws: wsObj as unknown as CloudWSClient,
    sentFrames,
    emitFrame(frame: WSFrame) {
      for (const cb of frameListeners) cb(frame);
    },
    setConnected(next: boolean) {
      connected = next;
      const snap = snapshot();
      for (const cb of phaseListeners) cb(snap);
    },
  };
}

function makeHost(overrides: Partial<HostItem> = {}): HostItem {
  return {
    id: 'h1',
    name: 'Mac Studio',
    os: 'darwin',
    arch: 'arm64',
    version: '0.4.21',
    online: true,
    lastSeenAt: '2026-12-28T10:00:00Z',
    lastAckSeq: 12,
    metrics: {},
    capabilities: [],
    clis: [],
    cloneRoot: '/Users/dev/repos',
    revokedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeProject(overrides: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: 'p1',
    hostId: 'h1',
    name: 'CC-AGENT',
    repoPath: '/Users/dev/repos/CC-AGENT',
    defaultBranch: 'main',
    safeCommands: [],
    createdAt: '2026-12-01T00:00:00Z',
    ...overrides,
  };
}

function makeTask(overrides: Partial<TaskItem> = {}): TaskItem {
  return {
    id: 'task_a',
    hostId: 'h1',
    projectId: 'p1',
    parentTaskId: null,
    role: 'orchestrator',
    title: 'Round 10 边界验证任务',
    description: 'test task',
    harness: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    mode: 'worktree',
    worktreePath: '/repo/wt',
    branchName: 'feat/r10',
    baseBranch: 'main',
    permissionLevel: 'auto_in_worktree',
    status: 'running',
    queueOrder: 0,
    queuedOffline: false,
    createdAt: '2026-12-28T09:00:00Z',
    updatedAt: '2026-12-28T10:00:00Z',
    ...overrides,
  };
}

function makeAnalytics(overrides: Partial<UsageAnalyticsResponse> = {}): UsageAnalyticsResponse {
  return {
    disclaimer: '测试统计口径',
    range: {
      from: '2026-12-01T00:00:00Z',
      to: '2026-12-28T00:00:00Z',
      granularity: 'day',
    },
    totals: {
      tasks: 5,
      sessions: 8,
      turns: 20,
      exactTurns: 18,
      estimatedTurns: 2,
      avgTokensPerTurn: 16_650,
      rateLimits: 1,
      imageCalls: 0,
      uncachedInputTokens: 45_000,
      cacheWriteTokens: 12_000,
      cacheReadTokens: 250_000,
      inputTokens: 307_000,
      outputTokens: 26_000,
      reasoningTokens: 7_500,
      totalTokens: 333_000,
      cacheHitRate: 81.4,
      actualCostUsd: 0.425,
      subscriptionEquivalentUsd: 1.85,
      equivalentCostUsd: 2.275,
    },
    series: [
      {
        bucket: '2026-12-27',
        label: '12/27',
        uncachedInputTokens: 20_000,
        cacheWriteTokens: 5_000,
        cacheReadTokens: 110_000,
        outputTokens: 11_000,
        reasoningTokens: 3_000,
        totalTokens: 146_000,
        actualCostUsd: 0.15,
        subscriptionEquivalentUsd: 0.85,
        turns: 8,
        byHarness: { codex: 90_000, claude: 56_000 },
        byOrchestration: { goal: 110_000, manual: 36_000 },
      },
      {
        bucket: '2026-12-28',
        label: '12/28',
        uncachedInputTokens: 25_000,
        cacheWriteTokens: 7_000,
        cacheReadTokens: 140_000,
        outputTokens: 15_000,
        reasoningTokens: 4_500,
        totalTokens: 187_000,
        actualCostUsd: 0.275,
        subscriptionEquivalentUsd: 1.0,
        turns: 12,
        byHarness: { codex: 100_000, claude: 87_000 },
        byOrchestration: { goal: 140_000, manual: 47_000 },
      },
    ],
    byHarness: [
      {
        harness: 'codex',
        sessions: 4,
        turns: 10,
        rateLimits: 1,
        imageCalls: 0,
        uncachedInputTokens: 25_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 150_000,
        inputTokens: 175_000,
        outputTokens: 15_000,
        reasoningTokens: 7_500,
        totalTokens: 190_000,
        cacheHitRate: 85.7,
        actualCostUsd: 0.12,
        subscriptionEquivalentUsd: 1.85,
        equivalentCostUsd: 1.97,
      },
    ],
    byChannel: [
      {
        channelId: 'ch_or_1',
        channelName: 'OpenRouter BYOK',
        billingKind: 'byok_api',
        channelKind: 'byok_api',
        carrierHarness: 'claude',
        wireProtocol: 'anthropic_messages',
        enabled: true,
        isDeleted: false,
        providerHint: 'openrouter.ai',
        sessions: 3,
        turns: 8,
        rateLimits: 0,
        uncachedInputTokens: 20_000,
        cacheWriteTokens: 12_000,
        cacheReadTokens: 100_000,
        inputTokens: 132_000,
        outputTokens: 11_000,
        reasoningTokens: 0,
        totalTokens: 143_000,
        cacheHitRate: 75.8,
        actualCostUsd: 0.425,
        subscriptionEquivalentUsd: 0,
        equivalentCostUsd: 0.425,
      },
    ],
    byModel: [
      {
        model: 'gpt-5.4-mixed',
        harness: 'codex',
        effort: 'high',
        sessions: 3,
        turns: 10,
        avgTokensPerTurn: 19_000,
        reasoningSharePercent: 40,
        uncachedInputTokens: 25_000,
        cacheWriteTokens: 0,
        cacheReadTokens: 150_000,
        inputTokens: 175_000,
        outputTokens: 15_000,
        reasoningTokens: 6_000,
        totalTokens: 190_000,
        cacheHitRate: 85.7,
        actualCostUsd: 0.425,
        subscriptionEquivalentUsd: 1.85,
        equivalentCostUsd: 2.275,
      },
      {
        model: 'claude-pure-byok',
        harness: 'claude',
        effort: 'medium',
        sessions: 2,
        turns: 6,
        avgTokensPerTurn: 12_000,
        reasoningSharePercent: 0,
        uncachedInputTokens: 10_000,
        cacheWriteTokens: 2_000,
        cacheReadTokens: 54_000,
        inputTokens: 66_000,
        outputTokens: 6_000,
        reasoningTokens: 0,
        totalTokens: 72_000,
        cacheHitRate: 81.8,
        actualCostUsd: 0.25,
        subscriptionEquivalentUsd: 0,
        equivalentCostUsd: 0.25,
      },
    ],
    byProject: [
      {
        projectId: 'p1',
        projectName: 'CC-AGENT',
        hostId: 'h1',
        hostName: 'Mac Studio',
        tasks: 5,
        turns: 20,
        uncachedInputTokens: 45_000,
        cacheWriteTokens: 12_000,
        cacheReadTokens: 250_000,
        inputTokens: 307_000,
        outputTokens: 26_000,
        reasoningTokens: 7_500,
        totalTokens: 333_000,
        cacheHitRate: 81.4,
        actualCostUsd: 0.425,
        subscriptionEquivalentUsd: 1.85,
        equivalentCostUsd: 2.275,
      },
    ],
    byHost: [
      {
        hostId: 'h1',
        hostName: 'Mac Studio',
        online: true,
        tasks: 5,
        turns: 20,
        uncachedInputTokens: 45_000,
        cacheWriteTokens: 12_000,
        cacheReadTokens: 250_000,
        inputTokens: 307_000,
        outputTokens: 26_000,
        reasoningTokens: 7_500,
        totalTokens: 333_000,
        cacheHitRate: 81.4,
        actualCostUsd: 0.425,
        subscriptionEquivalentUsd: 1.85,
        equivalentCostUsd: 2.275,
      },
    ],
    byOrchestration: [
      {
        source: 'goal',
        tasks: 2,
        sessions: 4,
        turns: 12,
        uncachedInputTokens: 30_000,
        cacheWriteTokens: 8_000,
        cacheReadTokens: 190_000,
        inputTokens: 228_000,
        outputTokens: 22_000,
        reasoningTokens: 6_000,
        totalTokens: 250_000,
        cacheHitRate: 83.3,
        actualCostUsd: 0.3,
        subscriptionEquivalentUsd: 1.4,
        equivalentCostUsd: 1.7,
      },
    ],
    byRole: [
      {
        role: 'primary',
        sessions: 6,
        turns: 18,
        uncachedInputTokens: 42_000,
        cacheWriteTokens: 12_000,
        cacheReadTokens: 240_000,
        inputTokens: 294_000,
        outputTokens: 24_000,
        reasoningTokens: 7_500,
        totalTokens: 318_000,
        cacheHitRate: 81.6,
        actualCostUsd: 0.425,
        subscriptionEquivalentUsd: 1.75,
        equivalentCostUsd: 2.175,
      },
    ],
    topTasks: [
      {
        taskId: 't-mixed',
        title: '混合计费高消耗任务',
        projectId: 'p1',
        projectName: 'CC-AGENT',
        harnesses: ['codex', 'claude'],
        orchestrationSource: 'goal',
        turns: 12,
        lastActiveAt: '2026-12-28T10:00:00Z',
        uncachedInputTokens: 30_000,
        cacheWriteTokens: 8_000,
        cacheReadTokens: 190_000,
        inputTokens: 228_000,
        outputTokens: 22_000,
        reasoningTokens: 6_000,
        totalTokens: 250_000,
        cacheHitRate: 83.3,
        actualCostUsd: 0.3,
        subscriptionEquivalentUsd: 1.4,
        equivalentCostUsd: 1.7,
      },
      {
        taskId: 't-byok',
        title: '纯 BYOK 计费任务',
        projectId: 'p1',
        projectName: 'CC-AGENT',
        harnesses: ['claude'],
        orchestrationSource: 'manual',
        turns: 4,
        lastActiveAt: '2026-12-28T09:00:00Z',
        uncachedInputTokens: 8_000,
        cacheWriteTokens: 2_000,
        cacheReadTokens: 40_000,
        inputTokens: 50_000,
        outputTokens: 5_000,
        reasoningTokens: 0,
        totalTokens: 55_000,
        cacheHitRate: 80,
        actualCostUsd: 0.125,
        subscriptionEquivalentUsd: 0,
        equivalentCostUsd: 0.125,
      },
    ],
    ...overrides,
  };
}

function makeTimeline(overrides: Partial<TaskTimelineResponse> = {}): TaskTimelineResponse {
  return {
    taskId: 'task_a',
    title: 'Round 10 边界验证任务',
    status: 'running',
    progress: {
      totalSteps: 4,
      completedSteps: 2,
    },
    sharedQuotaProtection: {
      active: false,
      role: 'supervisor',
      priority: 1,
      quotaStatus: 'healthy',
      throttleMultiplier: 1,
      reason: '当前共享额度健康，自动巡检正常启用。',
    },
    supervisorMarkdown: '# Supervisor Summary\n- All checks green',
    notes: [],
    items: [
      {
        id: 'ev_1',
        ts: '2026-12-28T09:10:00Z',
        kind: 'error',
        tone: 'red',
        title: '构建失败：类型检查错误',
        detail: 'tsc 检测到未定义引用，需要立即修复。',
      },
      {
        id: 'ev_2',
        ts: '2026-12-28T09:15:00Z',
        kind: 'supervisor',
        tone: 'purple',
        title: '监督者介入巡检',
        detail: '已同步 supervisor.md 摘要。',
      },
      {
        id: 'ev_3',
        ts: '2026-12-28T09:20:00Z',
        kind: 'dispatch',
        tone: 'blue',
        title: '派发子任务执行',
        detail: '启动子任务实现响应式补丁。',
        meta: { subtaskId: 'subtask_1234567890' },
      },
      {
        id: 'ev_4',
        ts: '2026-12-28T09:25:00Z',
        kind: 'milestone',
        tone: 'green',
        title: '阶段里程碑达成',
        detail: '完成核心回归套件验证。',
      },
    ],
    ...overrides,
  };
}

describe('Round 10 Observability Boundaries (Terminal, Usage Analytics & Task Timeline)', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    setViewportWidth(1280);
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    setViewportWidth(1280);
  });

  // ── WS1: TerminalView 6-Theme 16-Color ANSI WCAG AA Contrast ──
  it('WS1: resolveXtermTheme returns exact Dunhuang Dark/Light palettes and achieves >= 4.5:1 WCAG AA contrast across all 6 themes', () => {
    const dunhuangDark = resolveXtermTheme('dark', 'classic');
    expect(dunhuangDark.background).toBe('#0d0c0a');
    expect(dunhuangDark.cursor).toBe('#d49b4b');

    const dunhuangLight = resolveXtermTheme('light', 'classic');
    expect(dunhuangLight.background).toBe('#efe6d3');
    expect(dunhuangLight.cursor).toBe('#9a6b21');

    const presets: ThemePreset[] = ['song_zen', 'classic', 'monochrome'];
    const modes: Array<'light' | 'dark'> = ['light', 'dark'];
    const checkedKeys = [
      'foreground',
      'brightBlack',
      'red',
      'green',
      'yellow',
      'blue',
      'magenta',
      'cyan',
      'brightRed',
      'brightGreen',
      'brightYellow',
      'brightBlue',
      'brightMagenta',
      'brightCyan',
    ] as const;

    for (const preset of presets) {
      for (const mode of modes) {
        const palette = resolveXtermTheme(mode, preset);
        expect(palette.background).toBeTruthy();
        const bg = palette.background!;
        for (const key of checkedKeys) {
          const fg = palette[key];
          expect(fg, `${preset}/${mode} missing ${key}`).toBeTruthy();
          const ratio = wcagContrastRatio(fg!, bg);
          expect(
            ratio,
            `${preset}/${mode} ${key} (${fg}) on ${bg} contrast ${ratio.toFixed(2)}:1 < 4.5:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  // ── WS2: Fullscreen Escape Precedence, Pending Host Switch & Focus Restoration ──
  it('WS2: fullscreen Escape yields to higher modal, armed confirm, visible select menu, and .xterm focus (unless Shift+Escape), clears pendingHostSwitchId first, and restores focus via rAF', async () => {
    const { ws } = createMockWs(true);
    const hosts = [
      makeHost({ id: 'h1', name: 'Mac Studio' }),
      makeHost({ id: 'h2', name: 'Linux Box', os: 'linux' }),
    ];
    const onSelectHost = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <TerminalView
          ws={ws}
          hosts={hosts}
          selectedHostId="h1"
          theme="dark"
          themePreset="classic"
          onSelectHost={onSelectHost}
        />,
      );
    });
    await flushRaf();

    // Start PTY so disconnect/host-switch states can be exercised
    const startBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '启动远程终端',
    )!;
    act(() => startBtn.click());

    // Enter fullscreen
    const fsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '全屏',
    )!;
    act(() => fsBtn.click());
    const shell = container.querySelector<HTMLElement>('.v3-terminal-shell')!;
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    expect(shell.getAttribute('data-escape-trap')).toBe('true');

    // 1. Yield to higher modal (.v3-modal-backdrop and .cc-feedback-backdrop)
    const modalBackdrop = document.createElement('div');
    modalBackdrop.className = 'v3-modal-backdrop';
    document.body.appendChild(modalBackdrop);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    modalBackdrop.remove();

    const feedbackBackdrop = document.createElement('div');
    feedbackBackdrop.className = 'cc-feedback-backdrop';
    document.body.appendChild(feedbackBackdrop);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    feedbackBackdrop.remove();

    // 2. Yield to armed confirm arm (arm Disconnect, Escape disarms without exiting fullscreen)
    const disconnectBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '断开',
    )!;
    act(() => disconnectBtn.click());
    expect(disconnectBtn.textContent?.trim()).toBe('确认断开？');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(disconnectBtn.textContent?.trim()).toBe('断开');
    expect(shell.classList.contains('is-fullscreen')).toBe(true);

    // 3. Yield to visible .cc-studio-select-menu
    const fakeMenu = document.createElement('div');
    fakeMenu.className = 'cc-studio-select-menu';
    document.body.appendChild(fakeMenu);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    fakeMenu.remove();

    // 4. Trigger pendingHostSwitchId via host StudioSelect while PTY is open
    const hostTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择目标宿主机"]')!;
    act(() => hostTrigger.click());
    const linuxOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-studio-select-menu button')).find(
      (b) => b.textContent?.includes('Linux Box'),
    )!;
    expect(linuxOpt).toBeTruthy();
    act(() => linuxOpt.click());
    expect(container.textContent).toContain('断开并切换');

    // 5. Yield to .xterm focus on plain Escape (keeps both pendingHostSwitchId and fullscreen)
    const xtermInput = container.querySelector<HTMLTextAreaElement>('.xterm .xterm-helper-textarea')!;
    expect(xtermInput).toBeTruthy();
    act(() => xtermInput.focus());
    expect(document.activeElement).toBe(xtermInput);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    expect(container.textContent).toContain('断开并切换');

    // 6. Shift+Escape inside .xterm clears pendingHostSwitchId BEFORE exiting fullscreen
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container.textContent).not.toContain('断开并切换');
    expect(shell.classList.contains('is-fullscreen')).toBe(true);

    // 7. Second Shift+Escape inside .xterm exits fullscreen and restores focus to fullscreen button via rAF
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(shell.classList.contains('is-fullscreen')).toBe(false);
    expect(shell.getAttribute('data-escape-trap')).toBeNull();
    await flushRaf();
    expect(document.activeElement).toBe(fsBtn);

    act(() => root.unmount());
  });

  // ── WS2 / B2: Hidden Ancestor Auto-Exit via MutationObserver Without Focus Theft ──
  it('WS2/B2: MutationObserver auto-exits fullscreen when ancestor switches to display:none without stealing focus', async () => {
    const { ws } = createMockWs(true);
    const outerTabBtn = document.createElement('button');
    outerTabBtn.textContent = 'External Tab';
    document.body.appendChild(outerTabBtn);

    const hiddenAncestor = document.createElement('div');
    document.body.appendChild(hiddenAncestor);
    const root = createRoot(hiddenAncestor);

    act(() => {
      root.render(
        <TerminalView
          ws={ws}
          hosts={[makeHost()]}
          selectedHostId="h1"
          theme="dark"
          onSelectHost={vi.fn()}
        />,
      );
    });
    await flushRaf();

    const fsBtn = Array.from(hiddenAncestor.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '全屏',
    )!;
    act(() => fsBtn.click());
    const shell = hiddenAncestor.querySelector<HTMLElement>('.v3-terminal-shell')!;
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    expect(shell.getAttribute('data-escape-trap')).toBe('true');

    // Focus external tab button, then hide ancestor (e.g. dock tab switch)
    outerTabBtn.focus();
    expect(document.activeElement).toBe(outerTabBtn);

    act(() => {
      hiddenAncestor.style.display = 'none';
    });
    await flushMicrotasks();
    await flushRaf();

    expect(shell.classList.contains('is-fullscreen')).toBe(false);
    expect(shell.getAttribute('data-escape-trap')).toBeNull();
    expect(document.activeElement).toBe(outerTabBtn);

    act(() => root.unmount());
  });

  // ── WS2: Unmount with Active PTY Sends pty.close ──
  it('WS2: unmounting TerminalView with an active PTY sends pty.close frame cleanly', async () => {
    const { ws, sentFrames } = createMockWs(true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <TerminalView
          ws={ws}
          hosts={[makeHost({ id: 'h_active' })]}
          selectedHostId="h_active"
          theme="dark"
          onSelectHost={vi.fn()}
        />,
      );
    });
    await flushRaf();

    const startBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '启动远程终端',
    )!;
    act(() => startBtn.click());

    const openFrame = sentFrames.find((f) => f.type === 'pty.open');
    expect(openFrame).toBeTruthy();
    const openedPayload = openFrame!.payload as { ptyId: string; hostId: string };
    expect(openedPayload.hostId).toBe('h_active');

    act(() => root.unmount());

    const closeFrame = sentFrames.find((f) => f.type === 'pty.close');
    expect(closeFrame).toBeTruthy();
    expect(closeFrame!.payload).toEqual({
      ptyId: openedPayload.ptyId,
      hostId: 'h_active',
    });
  });

  // ── WS2: Mobile Quick-Key Touch Swipe vs Mouse Focus Preservation ──
  it('WS2: mobile quick-key buttons do not preventDefault on touch pointerdown while mouse pointerdown preserves terminal focus', async () => {
    setViewportWidth(375);
    const { ws } = createMockWs(true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <TerminalView
          ws={ws}
          hosts={[makeHost()]}
          selectedHostId="h1"
          theme="dark"
          onSelectHost={vi.fn()}
        />,
      );
    });
    await flushRaf();

    const startBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '启动远程终端',
    )!;
    act(() => startBtn.click());

    const escKeyBtn = container.querySelector<HTMLButtonElement>('button[aria-label="发送 Escape 键"]')!;
    expect(escKeyBtn).toBeTruthy();
    expect(escKeyBtn.disabled).toBe(false);

    const dispatchPointerDown = (pointerType: 'touch' | 'mouse') => {
      const ev = new Event('pointerdown', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'pointerType', { value: pointerType, configurable: true });
      act(() => {
        escKeyBtn.dispatchEvent(ev);
      });
      return ev;
    };

    const touchEv = dispatchPointerDown('touch');
    expect(touchEv.defaultPrevented).toBe(false);

    const mouseEv = dispatchPointerDown('mouse');
    expect(mouseEv.defaultPrevented).toBe(true);

    act(() => root.unmount());
  });

  // ── WS2: useBackDismiss Boolean Contract on Fullscreen Terminal ──
  it('WS2: useBackDismiss retains back sentinel when armed confirm or pendingHostSwitchId absorbs Back, and exits fullscreen when idle', async () => {
    setViewportWidth(375);
    const pushStateSpy = vi.spyOn(window.history, 'pushState');
    const { ws } = createMockWs(true);
    const hosts = [
      makeHost({ id: 'h1', name: 'Mac Studio' }),
      makeHost({ id: 'h2', name: 'Linux Box', os: 'linux' }),
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <TerminalView
          ws={ws}
          hosts={hosts}
          selectedHostId="h1"
          theme="dark"
          onSelectHost={vi.fn()}
        />,
      );
    });
    await flushRaf();

    // Start PTY & enter fullscreen (pushes initial back sentinel)
    const startBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '启动远程终端',
    )!;
    act(() => startBtn.click());
    const fsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '全屏',
    )!;
    act(() => fsBtn.click());

    const shell = container.querySelector<HTMLElement>('.v3-terminal-shell')!;
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    const callsAfterOpen = pushStateSpy.mock.calls.length;
    expect(callsAfterOpen).toBeGreaterThanOrEqual(1);

    // 1. Arm disconnect confirm -> popstate absorbs Back (returns false) and re-arms sentinel
    const disconnectBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '断开',
    )!;
    act(() => disconnectBtn.click());
    expect(disconnectBtn.textContent?.trim()).toBe('确认断开？');

    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(disconnectBtn.textContent?.trim()).toBe('断开');
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    expect(pushStateSpy.mock.calls.length).toBe(callsAfterOpen + 1);

    // 2. Open pendingHostSwitchId -> popstate clears pendingHostSwitchId (returns false) and re-arms sentinel
    const hostTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择目标宿主机"]')!;
    act(() => hostTrigger.click());
    const linuxOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-studio-select-menu button')).find(
      (b) => b.textContent?.includes('Linux Box'),
    )!;
    act(() => linuxOpt.click());
    expect(container.textContent).toContain('断开并切换');

    const callsBeforeSwitchBack = pushStateSpy.mock.calls.length;
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(container.textContent).not.toContain('断开并切换');
    expect(shell.classList.contains('is-fullscreen')).toBe(true);
    expect(pushStateSpy.mock.calls.length).toBe(callsBeforeSwitchBack + 1);

    // 3. Idle popstate exits fullscreen cleanly (returns true, does NOT re-push sentinel)
    const callsBeforeIdleExit = pushStateSpy.mock.calls.length;
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(shell.classList.contains('is-fullscreen')).toBe(false);
    expect(pushStateSpy.mock.calls.length).toBe(callsBeforeIdleExit);

    act(() => root.unmount());
  });

  // ── WS6: Idle/Offline/WS-Down/Ready Overlay & Disabled Host Select ──
  it('WS6: renders sibling idle overlay inside .v3-terminal-stage-wrap across no-host, offline-host, WS-down, and ready-to-start states', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const assertSiblingOverlay = () => {
      const stageWrap = container.querySelector<HTMLElement>('.v3-terminal-stage-wrap')!;
      const stage = stageWrap.querySelector<HTMLElement>('.v3-terminal-stage')!;
      const overlay = stageWrap.querySelector<HTMLElement>('.v3-terminal-empty-overlay')!;
      expect(overlay).toBeTruthy();
      expect(overlay.parentElement).toBe(stageWrap);
      expect(stage.contains(overlay)).toBe(false);
      return overlay;
    };

    const findStartCta = (overlay: HTMLElement) =>
      Array.from(overlay.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '启动远程终端',
      );

    // 1. No-host state: host StudioSelect disabled, no CTA
    const ws1 = createMockWs(true);
    act(() => {
      root.render(
        <TerminalView ws={ws1.ws} hosts={[]} selectedHostId={null} theme="dark" onSelectHost={vi.fn()} />,
      );
    });
    await flushRaf();
    const noHostOverlay = assertSiblingOverlay();
    expect(noHostOverlay.textContent).toContain('暂无已配对宿主机');
    expect(findStartCta(noHostOverlay)).toBeUndefined();
    const hostSelectTrigger = container.querySelector<HTMLButtonElement>('button[aria-label="选择目标宿主机"]')!;
    expect(hostSelectTrigger.disabled).toBe(true);

    // 2. Offline-host state
    act(() => {
      root.render(
        <TerminalView
          ws={ws1.ws}
          hosts={[makeHost({ id: 'h_off', name: 'Office Mini', online: false })]}
          selectedHostId="h_off"
          theme="dark"
          onSelectHost={vi.fn()}
        />,
      );
    });
    const offlineOverlay = assertSiblingOverlay();
    expect(offlineOverlay.textContent).toContain('宿主机 Office Mini 当前离线');
    expect(findStartCta(offlineOverlay)).toBeUndefined();
    expect(hostSelectTrigger.disabled).toBe(false);

    // 3. WS-down state
    act(() => {
      ws1.setConnected(false);
      root.render(
        <TerminalView
          ws={ws1.ws}
          hosts={[makeHost({ id: 'h1', name: 'Mac Studio', online: true })]}
          selectedHostId="h1"
          theme="dark"
          onSelectHost={vi.fn()}
        />,
      );
    });
    const wsDownOverlay = assertSiblingOverlay();
    expect(wsDownOverlay.textContent).toContain('云端实时连接未就绪');
    expect(findStartCta(wsDownOverlay)).toBeUndefined();

    // 4. Ready-to-start state with 启动远程终端 CTA
    act(() => {
      ws1.setConnected(true);
    });
    const readyOverlay = assertSiblingOverlay();
    expect(readyOverlay.textContent).toContain('远程交互终端已就绪');
    const ctaBtn = findStartCta(readyOverlay)!;
    expect(ctaBtn).toBeTruthy();

    act(() => ctaBtn.click());
    expect(container.querySelector('.v3-terminal-empty-overlay')).toBeNull();
    expect(ws1.sentFrames.some((f) => f.type === 'pty.open')).toBe(true);

    act(() => root.unmount());
  });

  // ── WS6: Localized pty.output Error & Honest Clipboard Read Guard ──
  it('WS6: localizes pty.output Host offline error via formatUiError and surfaces honest unsupported guidance when clipboard readText is unavailable or insecure', async () => {
    setViewportWidth(375);
    const { ws, sentFrames, emitFrame } = createMockWs(true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const origSecureDesc = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    const origClipDesc = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

    try {
      act(() => {
        root.render(
          <TerminalView
            ws={ws}
            hosts={[makeHost({ id: 'h1' })]}
            selectedHostId="h1"
            theme="dark"
            onSelectHost={vi.fn()}
          />,
        );
      });
      await flushRaf();

      const startBtn = Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '启动远程终端',
      )!;
      act(() => startBtn.click());
      const openPayload = sentFrames.find((f) => f.type === 'pty.open')!.payload as { ptyId: string };

      // 1. Emit pty.output with raw backend 'Host offline' error
      act(() => {
        emitFrame(
          createWSFrame('pty.output', {
            ptyId: openPayload.ptyId,
            hostId: 'h1',
            dataBase64: '',
            error: 'Host offline',
            closed: false,
          }),
        );
      });

      const banner = container.querySelector('.cc-banner');
      expect(banner?.textContent).toContain('目标宿主机当前离线');
      expect(banner?.textContent).not.toContain('Host offline');

      // 2. Non-secure context -> honest unsupported guidance (NOT '剪贴板为空')
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
      const pasteBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '粘贴',
      )!;
      expect(pasteBtn).toBeTruthy();

      await act(async () => {
        pasteBtn.click();
      });
      expect(container.querySelector('.cc-banner')?.textContent).toContain(
        '非安全上下文或浏览器不支持剪贴板读取',
      );
      expect(container.querySelector('.cc-banner')?.textContent).not.toContain('剪贴板为空');

      // 3. Secure context but missing navigator.clipboard.readText -> same honest guidance
      Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {} });
      await act(async () => {
        pasteBtn.click();
      });
      expect(container.querySelector('.cc-banner')?.textContent).toContain(
        '非安全上下文或浏览器不支持剪贴板读取',
      );
      expect(container.querySelector('.cc-banner')?.textContent).not.toContain('剪贴板为空');
    } finally {
      if (origSecureDesc) {
        Object.defineProperty(window, 'isSecureContext', origSecureDesc);
      } else {
        delete (window as unknown as { isSecureContext?: unknown }).isSecureContext;
      }
      if (origClipDesc) {
        Object.defineProperty(navigator, 'clipboard', origClipDesc);
      } else {
        delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
      act(() => root.unmount());
    }
  });

  // ── WS3 + B3a: Out-of-Order Analytics Drop & Refresh Stuck Recovery ──
  it('WS3/B3a: drops out-of-order stale analytics fetches and resets refreshing when invalid custom date supersedes an in-flight manual refresh', async () => {
    const req1 = deferred<UsageAnalyticsResponse>();
    const req2 = deferred<UsageAnalyticsResponse>();
    const reqCustom = deferred<UsageAnalyticsResponse>();
    const reqManual = deferred<UsageAnalyticsResponse>();

    const analyticsSpy = vi
      .spyOn(usageApi, 'analytics')
      .mockImplementationOnce(() => req1.promise)
      .mockImplementationOnce(() => req2.promise)
      .mockImplementationOnce(() => reqCustom.promise)
      .mockImplementationOnce(() => reqManual.promise);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<UsageAnalyticsPage projects={[makeProject()]} onOpenTask={vi.fn()} />);
    });

    // Switch to 7天 before initial 30天 finishes
    const btn7d = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '7天',
    )!;
    act(() => btn7d.click());
    expect(analyticsSpy).toHaveBeenCalledTimes(2);

    // Resolve newer 7天 request first (77.0k)
    await act(async () => {
      req2.resolve(
        makeAnalytics({
          totals: { ...makeAnalytics().totals, totalTokens: 77_000 },
        }),
      );
      await req2.promise;
    });
    expect(container.textContent).toContain('77.0k');

    // Late-arriving stale 30天 request (333.0k) MUST be dropped
    await act(async () => {
      req1.resolve(makeAnalytics());
      await req1.promise;
    });
    expect(container.textContent).toContain('77.0k');
    expect(container.textContent).not.toContain('333.0k');

    // B3a: Switch to 自定义 (prefills valid range -> reqCustom resolves)
    const customBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '自定义',
    )!;
    act(() => customBtn.click());
    await act(async () => {
      reqCustom.resolve(makeAnalytics());
      await reqCustom.promise;
    });

    // Click manual Refresh -> enters in-flight refreshing ('刷新中…')
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('刷新'),
    )!;
    act(() => refreshBtn.click());
    expect(refreshBtn.textContent).toContain('刷新中…');
    expect(refreshBtn.disabled).toBe(true);

    // Supersede in-flight manual refresh with an invalid empty start date
    const startInput = container.querySelector<HTMLInputElement>('input[aria-label="开始日期"]')!;
    await act(async () => {
      setInputValue(startInput, '');
    });

    // refreshing MUST reset immediately (never stuck on 刷新中…)
    expect(container.textContent).toContain('请选择开始日期');
    expect(refreshBtn.textContent).not.toContain('刷新中…');
    expect(refreshBtn.disabled).toBe(false);

    // Resolving superseded manual refresh afterwards keeps UI clean
    await act(async () => {
      reqManual.resolve(
        makeAnalytics({
          totals: { ...makeAnalytics().totals, totalTokens: 999_000 },
        }),
      );
      await reqManual.promise;
    });
    expect(container.textContent).not.toContain('999.0k');

    act(() => root.unmount());
  });

  // ── WS3: Mixed BYOK + Subscription Dual-Track Cost Rendering ──
  it('WS3: renders both 实付 and 等价 on mixed BYOK+Subscription rows in byModel & topTasks while hiding noisy 等价 $0.00 on pure BYOK rows', async () => {
    vi.spyOn(usageApi, 'analytics').mockResolvedValue(makeAnalytics());

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageAnalyticsPage projects={[makeProject()]} onOpenTask={vi.fn()} />);
    });

    // 1. Model & Effort tab
    const modelTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      (b) => b.textContent?.includes('模型与强度'),
    )!;
    act(() => modelTab.click());

    const modelRows = Array.from(container.querySelectorAll<HTMLElement>('.cc-usage-trow.is-model-grid'));
    const mixedModelRow = modelRows.find((r) => r.textContent?.includes('gpt-5.4-mixed'))!;
    const pureByokModelRow = modelRows.find((r) => r.textContent?.includes('claude-pure-byok'))!;
    expect(mixedModelRow.textContent).toContain('实付 $0.4250');
    expect(mixedModelRow.textContent).toContain('等价 $1.85');
    expect(pureByokModelRow.textContent).toContain('实付 $0.2500');
    expect(pureByokModelRow.textContent).not.toContain('等价');

    // 2. Top Tasks tab
    const topTab = Array.from(container.querySelectorAll<HTMLButtonElement>('button[role="tab"]')).find(
      (b) => b.textContent?.includes('Top 高消耗'),
    )!;
    act(() => topTab.click());

    const taskRows = Array.from(container.querySelectorAll<HTMLElement>('.cc-usage-trow.is-top-task-grid'));
    const mixedTaskRow = taskRows.find((r) => r.textContent?.includes('混合计费高消耗任务'))!;
    const pureByokTaskRow = taskRows.find((r) => r.textContent?.includes('纯 BYOK 计费任务'))!;
    expect(mixedTaskRow.textContent).toContain('实付 $0.3000');
    expect(mixedTaskRow.textContent).toContain('等价 $1.40');
    expect(pureByokTaskRow.textContent).toContain('实付 $0.1250');
    expect(pureByokTaskRow.textContent).not.toContain('等价');

    act(() => root.unmount());
  });

  // ── WS3 + B3b + B3c: Pricing Panel Escape, Z-Index Layering, Busy Lock, 2-Step Delete & Inline Error ──
  it('WS3/B3b/B3c: pricing panel Escape restores focus, yields to higher modals & armed delete (but NOT lower SettingsModal), locks controls while busy, requires two-step delete with sync double-submit guard, and recovers loadPricing errors inline', async () => {
    vi.spyOn(usageApi, 'analytics').mockResolvedValue(makeAnalytics());
    const catalogWithOverride: ModelPricingCatalogResponse = {
      overrides: [
        {
          id: 'ov_1',
          modelPattern: 'gpt-5.4-custom',
          displayName: 'GPT-5.4 Custom',
          inputPricePer1M: 2.5,
          cacheWritePricePer1M: 3.125,
          cacheReadPricePer1M: 0.25,
          outputPricePer1M: 10,
          updatedAt: '2026-12-28T00:00:00Z',
        },
      ],
      publicPresets: [],
    };

    const deleteReq = deferred<{ deleted: boolean }>();
    const pricingSpy = vi
      .spyOn(usageApi, 'pricing')
      .mockRejectedValueOnce(new Error('Pricing catalog failed'))
      .mockResolvedValue(catalogWithOverride);
    const deleteSpy = vi
      .spyOn(usageApi, 'deletePricing')
      .mockImplementation(() => deleteReq.promise as unknown as Promise<{ ok: true }>);

    // Lower SettingsModal backdrop (z-index 100) behind SecondaryModal (z-index 200)
    const lowerSettingsModal = document.createElement('div');
    lowerSettingsModal.className = 'v3-modal-backdrop';
    lowerSettingsModal.setAttribute('aria-modal', 'true');
    lowerSettingsModal.style.zIndex = '100';
    document.body.appendChild(lowerSettingsModal);

    const secondaryModal = document.createElement('div');
    secondaryModal.className = 'v3-modal-backdrop';
    secondaryModal.setAttribute('aria-modal', 'true');
    secondaryModal.style.zIndex = '200';
    document.body.appendChild(secondaryModal);

    const root = createRoot(secondaryModal);

    await act(async () => {
      root.render(<UsageAnalyticsPage projects={[makeProject()]} onOpenTask={vi.fn()} />);
    });

    const toggleBtn = Array.from(secondaryModal.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('单价配置'),
    )!;

    // 1. loadPricing failure renders inline retry notice inside pricing panel (NOT outer error banner)
    await act(async () => {
      toggleBtn.click();
    });
    const pricingPanel = secondaryModal.querySelector<HTMLElement>('.cc-usage-pricing-panel')!;
    expect(pricingPanel).toBeTruthy();
    expect(pricingPanel.textContent).toContain('加载单价配置失败');
    const outerBanners = Array.from(secondaryModal.querySelectorAll('.cc-banner')).filter(
      (el) => !pricingPanel.contains(el),
    );
    expect(outerBanners).toHaveLength(0);

    // Click inline Retry -> recovers and loads overrides
    const retryBtn = Array.from(pricingPanel.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重试',
    )!;
    await act(async () => {
      retryBtn.click();
    });
    expect(pricingSpy).toHaveBeenCalledTimes(2);
    expect(pricingPanel.textContent).toContain('gpt-5.4-custom');

    // 2. Two-step delete: first click arms '确认删除？'; Escape disarms without closing panel
    const delBtn = Array.from(pricingPanel.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '删除',
    )!;
    act(() => delBtn.click());
    expect(delBtn.textContent?.trim()).toBe('确认删除？');
    expect(deleteSpy).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(delBtn.textContent?.trim()).toBe('删除');
    expect(secondaryModal.querySelector('.cc-usage-pricing-panel')).toBeTruthy();

    // 3. Re-arm & double-click synchronously -> pricingBusyRef blocks second submit; B3b locks toggle & × & Escape
    act(() => delBtn.click());
    expect(delBtn.textContent?.trim()).toBe('确认删除？');
    act(() => {
      delBtn.click();
      delBtn.click();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(deleteSpy).toHaveBeenCalledWith('ov_1');

    const closeBtn = pricingPanel.querySelector<HTMLButtonElement>('button[aria-label="关闭单价配置"]')!;
    expect(closeBtn.disabled).toBe(true);
    expect(toggleBtn.disabled).toBe(true);
    // Capture Escape while busy MUST NOT close panel
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(secondaryModal.querySelector('.cc-usage-pricing-panel')).toBeTruthy();

    // Resolve delete
    await act(async () => {
      deleteReq.resolve({ deleted: true });
      await deleteReq.promise;
    });
    expect(closeBtn.disabled).toBe(false);
    expect(toggleBtn.disabled).toBe(false);

    // 4. Higher modal (z-index 300) blocks pricing panel Escape
    const higherFeedback = document.createElement('div');
    higherFeedback.className = 'cc-feedback-backdrop';
    higherFeedback.setAttribute('aria-modal', 'true');
    higherFeedback.style.zIndex = '300';
    document.body.appendChild(higherFeedback);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(secondaryModal.querySelector('.cc-usage-pricing-panel')).toBeTruthy();
    higherFeedback.remove();

    // 5. B3c: Lower SettingsModal (z-index 100) does NOT block pricing panel Escape inside SecondaryModal (z-index 200)
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(secondaryModal.querySelector('.cc-usage-pricing-panel')).toBeNull();
    await flushRaf();
    expect(document.activeElement).toBe(toggleBtn);

    // 6. B3b embedded mode: embedded '单价' toggle is also disabled while loadPricing is in-flight
    const embeddedPricingReq = deferred<ModelPricingCatalogResponse>();
    pricingSpy.mockImplementationOnce(() => embeddedPricingReq.promise);
    const embeddedWrap = document.createElement('div');
    document.body.appendChild(embeddedWrap);
    const embeddedRoot = createRoot(embeddedWrap);
    await act(async () => {
      embeddedRoot.render(<UsageAnalyticsPage embedded projects={[makeProject()]} onOpenTask={vi.fn()} />);
    });
    const embeddedToggle = Array.from(embeddedWrap.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '单价',
    )!;
    act(() => embeddedToggle.click());
    expect(embeddedToggle.disabled).toBe(true);
    await act(async () => {
      embeddedPricingReq.resolve(catalogWithOverride);
      await embeddedPricingReq.promise;
    });
    expect(embeddedToggle.disabled).toBe(false);

    act(() => {
      embeddedRoot.unmount();
      root.unmount();
    });
  });

  // ── WS4: Accessible Tap Chart, Dynamic Stack Legends & Roving Tablist ──
  it('WS4: stacked chart uses role="group" with toggleable bar aria-pressed + polite readout, renders dynamic stack legends, and supports roving Arrow/Home/End tablist linked to tabpanel', async () => {
    vi.spyOn(usageApi, 'analytics').mockResolvedValue(makeAnalytics());

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<UsageAnalyticsPage projects={[makeProject()]} onOpenTask={vi.fn()} />);
    });

    // 1. Chart stage uses role="group" (NOT role="img")
    const stage = container.querySelector<HTMLElement>('.cc-usage-bars-stage')!;
    expect(stage.getAttribute('role')).toBe('group');
    expect(stage.getAttribute('role')).not.toBe('img');

    const bars = Array.from(stage.querySelectorAll<HTMLButtonElement>('.cc-usage-bar-col'));
    expect(bars).toHaveLength(2);
    // Default active point is the latest bucket (12/28)
    expect(bars[0]!.getAttribute('aria-pressed')).toBe('false');
    expect(bars[1]!.getAttribute('aria-pressed')).toBe('true');

    // Clicking first bar updates aria-pressed and aria-live="polite" readout
    act(() => bars[0]!.click());
    expect(bars[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(bars[1]!.getAttribute('aria-pressed')).toBe('false');
    const readout = container.querySelector<HTMLElement>('.cc-usage-bucket-bar[aria-live="polite"]')!;
    expect(readout).toBeTruthy();
    expect(readout.textContent).toContain('12/27');
    expect(readout.textContent).toContain('146.0k');

    // 2. Switching stack mode updates aria-pressed & renders dynamic series legend
    const harnessModeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '按执行引擎',
    )!;
    const orchModeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '按编排来源',
    )!;

    act(() => harnessModeBtn.click());
    expect(harnessModeBtn.getAttribute('aria-pressed')).toBe('true');
    const harnessLegend = container.querySelector<HTMLElement>('.cc-usage-stack-legend');
    expect(harnessLegend?.textContent).toContain('codex');
    expect(harnessLegend?.textContent).toContain('claude');

    act(() => orchModeBtn.click());
    expect(orchModeBtn.getAttribute('aria-pressed')).toBe('true');
    expect(harnessModeBtn.getAttribute('aria-pressed')).toBe('false');
    const orchLegend = container.querySelector<HTMLElement>('.cc-usage-stack-legend');
    expect(orchLegend?.textContent).toContain('Goal Mode');
    expect(orchLegend?.textContent).toContain('手动交互对话');

    // 3. Breakdown role="tablist" roving focus (ArrowRight/ArrowLeft/Home/End) + tabpanel linkage
    const tablist = container.querySelector<HTMLElement>('[role="tablist"]')!;
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs).toHaveLength(5);

    const assertTabLinked = (idx: number) => {
      const panel = container.querySelector<HTMLElement>('[role="tabpanel"]')!;
      expect(tabs[idx]!.getAttribute('aria-selected')).toBe('true');
      expect(tabs[idx]!.tabIndex).toBe(0);
      expect(panel.id).toBe(tabs[idx]!.getAttribute('aria-controls'));
      expect(panel.getAttribute('aria-labelledby')).toBe(tabs[idx]!.id);
      for (let j = 0; j < tabs.length; j += 1) {
        if (j !== idx) {
          expect(tabs[j]!.tabIndex).toBe(-1);
          expect(tabs[j]!.getAttribute('aria-selected')).toBe('false');
        }
      }
    };

    assertTabLinked(0);
    tabs[0]!.focus();

    act(() => {
      tabs[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(tabs[1]);
    assertTabLinked(1);

    act(() => {
      tabs[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(tabs[4]);
    assertTabLinked(4);

    act(() => {
      tabs[4]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(tabs[3]);
    assertTabLinked(3);

    act(() => {
      tabs[3]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(tabs[0]);
    assertTabLinked(0);

    act(() => root.unmount());
  });

  // ── WS4: 6-Theme Chart Tokens & Post-L26700 CSS Contracts ──
  it('WS4: theme.css defines --chart-s1..s7 across all 6 themes (distinct Monochrome s1/s2) and places post-L26700 touch, fullscreen, kb-open & timeline-search rules before reduced-motion', () => {
    const cssPath = resolve(process.cwd(), 'src/styles/theme.css');
    const css = readFileSync(cssPath, 'utf8');
    const lines = css.split('\n');

    // 1. All 6 theme blocks define --chart-s1..--chart-s7
    const chartS1Matches = css.match(/--chart-s1:\s*#[0-9a-fA-F]{6};/g) ?? [];
    expect(chartS1Matches.length).toBe(6);
    for (let s = 1; s <= 7; s += 1) {
      const re = new RegExp(`--chart-s${s}:\\s*#[0-9a-fA-F]{6};`, 'g');
      expect((css.match(re) ?? []).length, `--chart-s${s} must be defined in all 6 themes`).toBe(6);
    }

    // Distinct Monochrome s1 vs s2 (both dark and light blocks)
    const monoDarkIdx = css.indexOf("[data-theme-preset='monochrome'] {");
    const monoLightIdx = css.indexOf("[data-theme-preset='monochrome'][data-theme='light'] {");
    expect(monoDarkIdx).toBeGreaterThan(-1);
    expect(monoLightIdx).toBeGreaterThan(monoDarkIdx);

    const monoDarkSlice = css.slice(monoDarkIdx, monoLightIdx);
    const monoDarkS1 = monoDarkSlice.match(/--chart-s1:\s*(#[0-9a-fA-F]{6});/)?.[1];
    const monoDarkS2 = monoDarkSlice.match(/--chart-s2:\s*(#[0-9a-fA-F]{6});/)?.[1];
    expect(monoDarkS1).toBeTruthy();
    expect(monoDarkS2).toBeTruthy();
    expect(monoDarkS1).not.toBe(monoDarkS2);

    const monoLightSlice = css.slice(monoLightIdx, monoLightIdx + 4000);
    const monoLightS1 = monoLightSlice.match(/--chart-s1:\s*(#[0-9a-fA-F]{6});/)?.[1];
    const monoLightS2 = monoLightSlice.match(/--chart-s2:\s*(#[0-9a-fA-F]{6});/)?.[1];
    expect(monoLightS1).toBeTruthy();
    expect(monoLightS2).toBeTruthy();
    expect(monoLightS1).not.toBe(monoLightS2);

    // 2. Post-L26700 override placement: after L26148 (and L26700) & before final prefers-reduced-motion
    const dateOverrideLine =
      lines.findIndex((l) => l.includes('.cc-input.cc-usage-date-input {')) + 1;
    const lastReducedMotionLine =
      lines.length -
      [...lines].reverse().findIndex((l) => l.includes('@media (prefers-reduced-motion: reduce)'));
    expect(dateOverrideLine).toBeGreaterThan(26148);
    expect(dateOverrideLine).toBeGreaterThan(26700);
    expect(dateOverrideLine).toBeLessThan(lastReducedMotionLine);

    const post26700Slice = lines.slice(26700, lastReducedMotionLine).join('\n');
    expect(post26700Slice).toMatch(
      /\.cc-input\.cc-usage-date-input\s*\{[^}]*font-size:\s*16px\s*!important;[^}]*min-height:\s*40px\s*!important;/s,
    );
    expect(post26700Slice).toMatch(
      /html\[data-kb-open='1'\]\s*\.v3-terminal-cwd-bar[\s\S]*?html\[data-kb-open='1'\]\s*\.v3-terminal-quick-row[\s\S]*?display:\s*none\s*!important;/,
    );
    expect(post26700Slice).toMatch(
      /html\[data-kb-open='1'\]\s*\.v3-terminal-stage-wrap[\s\S]*?min-height:\s*120px\s*!important;/,
    );
    expect(post26700Slice).toMatch(
      /\.cc-input\.cc-timeline-search-input\s*\{[^}]*padding-right:\s*40px;/s,
    );

    // 3. Fullscreen chrome suppression & stage-wrap / empty-overlay overflow contracts
    expect(css).toMatch(
      /body:has\(\.v3-terminal-shell\.is-fullscreen\)\s*\.cc-feedback-fab[\s\S]*?body:has\(\.v3-terminal-shell\.is-fullscreen\)\s*\.dharma-muyu-root[\s\S]*?body:has\(\.v3-terminal-shell\.is-fullscreen\)\s*\.v3-host-notify-stack\s*\{[^}]*pointer-events:\s*none\s*!important;/s,
    );
    expect(css).toMatch(/\.v3-terminal-stage-wrap\s*\{[^}]*overflow:\s*hidden;/s);
    expect(css).toMatch(/\.v3-terminal-empty-overlay\s*\{[^}]*overflow-y:\s*auto;/s);
  });

  // ── WS5 + B1: Timeline Kind Filters, Search, Blurred Escape Fix, Filtered-Empty & Folding ──
  it('WS5/B1: filters by kind & search, sets data-escape-trap only when search is focused and non-empty (clears on blur), guards IME Escape, shows filtered-empty reset, and folds >25 items & >240-char details', async () => {
    const longDetail = '超长诊断详情内容：'.repeat(35); // > 240 chars
    const manyItems = Array.from({ length: 28 }, (_, i) => ({
      id: `ev_${i + 1}`,
      ts: `2026-12-28T09:${String(i % 60).padStart(2, '0')}:00Z`,
      kind: i === 0 ? 'error' : i === 1 ? 'supervisor' : 'dispatch',
      tone: (i === 0 ? 'red' : i === 1 ? 'purple' : 'blue') as 'red' | 'purple' | 'blue',
      title: i === 0 ? '致命构建异常' : `时间线步骤 #${i + 1}`,
      detail: i === 0 ? longDetail : `步骤 ${i + 1} 正常流转`,
    }));

    vi.spyOn(tasksApi, 'getTimeline').mockResolvedValue(makeTimeline({ items: manyItems }));

    const parentReactEscSpy = vi.fn();
    const onModalClose = vi.fn();
    function TimelineModalHarness() {
      const modalRef = useRef<HTMLDivElement | null>(null);
      useModalFocus({ open: true, containerRef: modalRef, onClose: onModalClose });
      return (
        <div
          ref={modalRef}
          className="v3-modal-backdrop"
          aria-modal="true"
          onKeyDown={(e) => {
            if (e.key === 'Escape') parentReactEscSpy();
          }}
        >
          <TaskTimelinePage task={makeTask()} onOpenSubtask={vi.fn()} />
        </div>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<TimelineModalHarness />);
    });

    // 1. >25 items fold to 25 initially and expand cleanly
    expect(container.querySelectorAll('.cc-timeline-item')).toHaveLength(25);
    const foldBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('展开全部 (28 条)'),
    )!;
    expect(foldBtn.getAttribute('aria-expanded')).toBe('false');
    act(() => foldBtn.click());
    expect(container.querySelectorAll('.cc-timeline-item')).toHaveLength(28);
    expect(foldBtn.getAttribute('aria-expanded')).toBe('true');

    // 2. >240-char detail folds and expands cleanly
    const firstDetail = container.querySelector('.cc-timeline-item-detail')!;
    expect(firstDetail.textContent!.length).toBeLessThan(longDetail.length);
    const expandDetailBtn = container.querySelector<HTMLButtonElement>('.cc-timeline-item-more-btn')!;
    expect(expandDetailBtn.textContent?.trim()).toBe('展开详情');
    expect(expandDetailBtn.getAttribute('aria-expanded')).toBe('false');
    act(() => expandDetailBtn.click());
    expect(firstDetail.textContent).toBe(longDetail);
    expect(expandDetailBtn.textContent?.trim()).toBe('收起');
    expect(expandDetailBtn.getAttribute('aria-expanded')).toBe('true');

    // 3. Kind filter chips update aria-pressed and filter list
    const errorChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-timeline-filter-chip')).find(
      (b) => b.textContent?.includes('异常/告警'),
    )!;
    act(() => errorChip.click());
    expect(errorChip.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('.cc-timeline-item')).toHaveLength(1);

    // 4. B1: data-escape-trap is "true" ONLY when search input is BOTH focused AND non-empty
    const searchWrap = container.querySelector<HTMLElement>('.cc-timeline-search-wrap')!;
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索时间线事件"]')!;
    expect(searchWrap.getAttribute('data-escape-trap')).toBeNull();

    // Focused + empty -> still null
    act(() => searchInput.focus());
    expect(searchWrap.getAttribute('data-escape-trap')).toBeNull();

    // Focused + non-empty -> "true"
    act(() => setInputValue(searchInput, '不存在的关键词'));
    expect(searchWrap.getAttribute('data-escape-trap')).toBe('true');

    // Filtered-empty shows StatePanel with 重置筛选
    expect(container.textContent).toContain('未找到匹配的时间线事件');
    const resetFilterBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重置筛选',
    )!;
    expect(resetFilterBtn).toBeTruthy();

    // Blur while non-empty -> B1 clears data-escape-trap so SecondaryModal Escape never wedges!
    act(() => searchInput.blur());
    expect(searchWrap.getAttribute('data-escape-trap')).toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onModalClose).toHaveBeenCalledTimes(1);

    // Re-focus -> data-escape-trap returns; IME Escape (keyCode 229) does NOT clear search or close modal
    act(() => searchInput.focus());
    expect(searchWrap.getAttribute('data-escape-trap')).toBe('true');
    act(() => {
      searchInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, cancelable: true }),
      );
    });
    expect(searchInput.value).toBe('不存在的关键词');
    expect(onModalClose).toHaveBeenCalledTimes(1);

    // Non-IME Escape clears search without bubbling to React parent or closing SecondaryModal
    parentReactEscSpy.mockClear();
    const escEv = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      searchInput.dispatchEvent(escEv);
    });
    expect(searchInput.value).toBe('');
    expect(escEv.defaultPrevented).toBe(true);
    expect(parentReactEscSpy).not.toHaveBeenCalled();
    expect(onModalClose).toHaveBeenCalledTimes(1);
    expect(searchWrap.getAttribute('data-escape-trap')).toBeNull();

    // Trigger filtered-empty again and click 重置筛选 to restore all items
    act(() => setInputValue(searchInput, 'zero-hit'));
    const resetBtn2 = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重置筛选',
    )!;
    act(() => resetBtn2.click());
    expect(searchInput.value).toBe('');
    expect(container.querySelectorAll('.cc-timeline-item')).toHaveLength(25);

    act(() => root.unmount());
  });

  // ── WS5 + B4: Cross-Task Concurrency, Sync Double-Click, Auto-Disarm on Clear, IME Cmd/Ctrl+Enter & Inline Retry ──
  it('WS5/B4: cross-task switch discards stale wake/note completions & resets state, blocks sync double-submit, auto-disarms backConfirm & dangerActionConfirm when summary clears, guards IME Cmd/Ctrl+Enter, and shows inline Retry banner on refresh error', async () => {
    const timelineA = makeTimeline({
      taskId: 'task_a',
      title: '任务 A',
    });
    const timelineB = makeTimeline({
      taskId: 'task_b',
      title: '任务 B',
      items: [
        {
          id: 'ev_b1',
          ts: '2026-12-28T09:31:00Z',
          kind: 'milestone',
          tone: 'green',
          title: '任务 B 独有节点',
          detail: '仅属于任务 B',
        },
      ],
    });

    const getTimelineSpy = vi.spyOn(tasksApi, 'getTimeline').mockImplementation(async (id: string) => {
      return id === 'task_b' ? timelineB : timelineA;
    });
    const wakeADef = deferred<{ skippedByQuotaProtection?: boolean }>();
    const wakeSpy = vi
      .spyOn(tasksApi, 'wakeSupervisor')
      .mockImplementationOnce(() => wakeADef.promise as never)
      .mockResolvedValue({ skippedByQuotaProtection: false } as never);
    const noteBDef = deferred<{ ok: true }>();
    const noteSpy = vi
      .spyOn(tasksApi, 'addSupervisorNote')
      .mockImplementationOnce(() => noteBDef.promise as never)
      .mockResolvedValue({ ok: true } as never);

    const onBack = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<TaskTimelinePage task={makeTask({ id: 'task_a', title: '任务 A' })} onBack={onBack} onOpenSubtask={vi.fn()} />);
    });

    // 1. Set filter, search, and start Wake on task_a with synchronous double-click
    const errorChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-timeline-filter-chip')).find(
      (b) => b.textContent?.includes('异常/告警'),
    )!;
    const searchInput = container.querySelector<HTMLInputElement>('input[aria-label="搜索时间线事件"]')!;
    act(() => {
      errorChip.click();
      setInputValue(searchInput, '构建');
    });

    const wakeBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('立即唤醒监督者'),
    )!;
    act(() => {
      wakeBtn.click();
      wakeBtn.click();
    });
    expect(wakeSpy).toHaveBeenCalledTimes(1);
    expect(wakeSpy).toHaveBeenCalledWith('task_a', 'manual');

    // 2. Switch to task_b mid-flight -> resets filters/search & discards late task_a wake completion
    await act(async () => {
      root.render(<TaskTimelinePage task={makeTask({ id: 'task_b', title: '任务 B' })} onBack={onBack} onOpenSubtask={vi.fn()} />);
    });
    expect(container.textContent).toContain('任务 B 独有节点');
    expect(container.querySelector<HTMLInputElement>('input[aria-label="搜索时间线事件"]')!.value).toBe('');
    const allChip = Array.from(container.querySelectorAll<HTMLButtonElement>('.cc-timeline-filter-chip')).find(
      (b) => b.textContent?.includes('全部'),
    )!;
    expect(allChip.getAttribute('aria-pressed')).toBe('true');

    const timelineCallsBeforeLateWake = getTimelineSpy.mock.calls.length;
    await act(async () => {
      wakeADef.resolve({ skippedByQuotaProtection: false });
      await wakeADef.promise;
    });
    // Late task_a completion MUST NOT show notice or trigger reload on task_b
    expect(container.textContent).not.toContain('已唤醒独立只读监督者');
    expect(getTimelineSpy.mock.calls.length).toBe(timelineCallsBeforeLateWake);

    // 3. IME Ctrl+Enter does NOT submit; non-IME Ctrl+Enter submits post_note (and sync double-click submits once)
    const textarea = container.querySelector<HTMLTextAreaElement>('.cc-timeline-note-textarea')!;
    act(() => setInputValue(textarea, '正常进度记录'));

    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, keyCode: 229, bubbles: true, cancelable: true }),
      );
      const composingEv = new KeyboardEvent('keydown', {
        key: 'Enter',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      });
      Object.defineProperty(composingEv, 'isComposing', { value: true, configurable: true });
      textarea.dispatchEvent(composingEv);
    });
    expect(noteSpy).not.toHaveBeenCalled();

    // Non-IME Ctrl+Enter fires once, synchronous double-click on submit button is blocked by submittingNoteRef
    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('提交监督动作'),
    )!;
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
      submitBtn.click();
    });
    expect(noteSpy).toHaveBeenCalledTimes(1);
    expect(noteSpy).toHaveBeenCalledWith('task_b', {
      action: 'post_note',
      summary: '正常进度记录',
      targetRole: undefined,
    });
    await act(async () => {
      noteBDef.resolve({ ok: true });
      await noteBDef.promise;
    });

    // 4. B4: pause_task arms dangerActionConfirm on Ctrl+Enter; clearing summary auto-disarms BOTH backConfirm & dangerActionConfirm
    const actionSelect = container.querySelector<HTMLButtonElement>('button[aria-label="选择监督动作"]')!;
    act(() => actionSelect.click());
    const pauseOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-studio-select-menu button')).find(
      (b) => b.textContent?.includes('暂停异常任务'),
    )!;
    act(() => pauseOpt.click());

    act(() => setInputValue(textarea, '准备暂停异常任务'));
    const backBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('返回工作台'),
    )!;
    act(() => backBtn.click());
    expect(backBtn.textContent).toContain('有未提交笔记，确认返回？');
    expect(onBack).not.toHaveBeenCalled();

    // First Ctrl+Enter on danger action arms confirm (does NOT submit yet)
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(noteSpy).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('再次点击确认暂停任务');

    // B4: Clearing summary auto-disarms BOTH backConfirm AND dangerActionConfirm
    act(() => setInputValue(textarea, ''));
    expect(backBtn.textContent).toContain('← 返回工作台');
    expect(container.textContent).not.toContain('再次点击确认暂停任务');
    expect(container.textContent).toContain('执行：暂停异常任务');

    // Re-enter summary and confirm danger action with two Ctrl+Enters
    act(() => setInputValue(textarea, '确认暂停'));
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container.textContent).toContain('再次点击确认暂停任务');
    await act(async () => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(noteSpy).toHaveBeenCalledTimes(2);
    expect(noteSpy).toHaveBeenLastCalledWith('task_b', {
      action: 'pause_task',
      summary: '确认暂停',
      targetRole: undefined,
    });

    // 5. Inline error <Banner> offers Retry when data is already loaded
    getTimelineSpy.mockRejectedValueOnce(new Error('Host offline'));
    const refreshBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '刷新',
    )!;
    await act(async () => {
      refreshBtn.click();
    });
    expect(container.textContent).toContain('任务 B 独有节点'); // Loaded data preserved
    const errBanner = container.querySelector('.cc-banner')!;
    expect(errBanner.textContent).toContain('目标宿主机当前离线');
    const retryBtn = Array.from(errBanner.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '重试',
    )!;
    expect(retryBtn).toBeTruthy();

    await act(async () => {
      retryBtn.click();
    });
    expect(container.querySelector('.cc-banner.cc-banner-error')).toBeNull();

    // 6. Escalate danger arm + cross-task switch mid-flight discards late addSupervisorNote completion
    const escalateNoteDef = deferred<{ ok: true }>();
    noteSpy.mockImplementationOnce(() => escalateNoteDef.promise as never);
    act(() => actionSelect.click());
    const escalateOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('.cc-studio-select-menu button')).find(
      (b) => b.textContent?.includes('升级告警给用户'),
    )!;
    act(() => escalateOpt.click());
    act(() => setInputValue(textarea, '需要人工升级告警'));
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(container.textContent).toContain('再次点击确认升级告警');
    act(() => {
      textarea.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(noteSpy).toHaveBeenCalledTimes(3);

    // Switch to task_c while escalate note is still in-flight -> late completion must be discarded
    const timelineC = makeTimeline({
      taskId: 'task_c',
      title: '任务 C',
      items: [
        {
          id: 'ev_c1',
          ts: '2026-12-28T09:41:00Z',
          kind: 'milestone',
          tone: 'green',
          title: '任务 C 独有节点',
          detail: '仅属于任务 C',
        },
      ],
    });
    getTimelineSpy.mockResolvedValueOnce(timelineC);
    await act(async () => {
      root.render(
        <TaskTimelinePage task={makeTask({ id: 'task_c', title: '任务 C' })} onBack={onBack} onOpenSubtask={vi.fn()} />,
      );
    });
    expect(container.textContent).toContain('任务 C 独有节点');
    const callsBeforeLateNote = getTimelineSpy.mock.calls.length;
    await act(async () => {
      escalateNoteDef.resolve({ ok: true });
      await escalateNoteDef.promise;
    });
    expect(container.textContent).not.toContain('已执行监督动作');
    expect(getTimelineSpy.mock.calls.length).toBe(callsBeforeLateNote);

    act(() => root.unmount());
  });
});
