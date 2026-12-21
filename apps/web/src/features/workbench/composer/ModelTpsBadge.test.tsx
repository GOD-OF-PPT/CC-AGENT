// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostItem, ProjectItem } from '../../../lib/api';
import type { ModelTpsSnapshot } from '../../../lib/modelTps';
import type { UnifiedSessionItem } from '../sessionGrouping';
import { ThreadSidebar } from '../ThreadSidebar';
import { AssistantMessageActions } from '../timeline/MessageActions';
import { WorkingStatusRow } from '../timeline/WorkingStatusRow';
import { ModelTpsBadge } from './ModelTpsBadge';

const NOW_ISO = '2026-12-21T12:00:00.000Z';

const HOST: HostItem = {
  id: 'h1',
  name: 'MacStudio',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.20',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true }],
  cloneRoot: '~/githome',
  revokedAt: null,
  createdAt: NOW_ISO,
};

const PROJECT: ProjectItem = {
  id: 'p1',
  hostId: 'h1',
  name: 'CC-AGENT',
  repoPath: '/Users/gordon/githome/CC-AGENT',
  defaultBranch: 'main',
  safeCommands: [],
  createdAt: NOW_ISO,
};

describe('Session-bound explicit real-time TPS UI surfaces', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('renders alwaysVisible session header badge (TPS —, TPS 等待首字…, TPS 58.4 tok/s) and session detail popover', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const emptyIdle: ModelTpsSnapshot = {
      taskId: 't1',
      modelKey: 'codex::native::gpt-6.2-sol',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      channelId: null,
      phase: 'idle',
      currentTps: null,
      peakTps: null,
      averageTps: null,
      effectiveTps: null,
      outputTokens: 0,
      exactTokens: false,
      activeDecodeMs: 0,
      ttftMs: null,
      updatedAtMs: Date.now(),
    };

    // When alwaysVisible=false (default), hidden when idle without TPS
    act(() => {
      root.render(<ModelTpsBadge tps={emptyIdle} />);
    });
    expect(container.querySelector('.v3-tps-pill-btn')).toBeNull();

    // When alwaysVisible=true (Session Header), explicitly renders `TPS —` and opens helpful idle popover
    act(() => {
      root.render(<ModelTpsBadge tps={emptyIdle} alwaysVisible showLabel />);
    });
    const emptyBtn = container.querySelector('.v3-tps-pill-btn') as HTMLButtonElement;
    expect(emptyBtn).toBeTruthy();
    expect(emptyBtn.className).toContain('is-empty');
    expect(emptyBtn.textContent).toContain('TPS —');

    act(() => {
      emptyBtn.click();
    });
    const emptyPop = document.body.querySelector('.v3-tps-popover.is-fixed-portal') as HTMLElement;
    expect(emptyPop).toBeTruthy();
    expect(emptyPop.textContent).toContain('当前会话实时 TPS');
    expect(emptyPop.textContent).toContain('当前会话暂无输出速率记录');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.v3-tps-popover')).toBeNull();

    // Waiting for first token renders `TPS 等待首字…`
    act(() => {
      root.render(<ModelTpsBadge tps={{ ...emptyIdle, phase: 'waiting' }} alwaysVisible showLabel />);
    });
    const waitBtn = container.querySelector('.v3-tps-pill-btn') as HTMLButtonElement;
    expect(waitBtn.className).toContain('is-waiting');
    expect(waitBtn.textContent).toContain('TPS 等待首字…');

    // Live streaming renders `TPS 58.4 tok/s`, never sets both data-tip and title
    const streamingSnap: ModelTpsSnapshot = {
      ...emptyIdle,
      phase: 'streaming',
      currentTps: 58.4,
      peakTps: 74.2,
      averageTps: 54.1,
      effectiveTps: 49.3,
      outputTokens: 450,
      exactTokens: true,
      activeDecodeMs: 8300,
      ttftMs: 820,
    };
    act(() => {
      root.render(<ModelTpsBadge tps={streamingSnap} alwaysVisible showLabel />);
    });
    const streamBtn = container.querySelector('.v3-tps-pill-btn') as HTMLButtonElement;
    expect(streamBtn.className).toContain('is-streaming');
    expect(streamBtn.textContent).toContain('TPS 58.4 tok/s');
    expect(streamBtn.getAttribute('title')).toBeTruthy();
    expect(streamBtn.getAttribute('data-tip')).toBeNull();

    act(() => {
      streamBtn.click();
    });
    const pop = document.body.querySelector('.v3-tps-popover.is-fixed-portal') as HTMLElement;
    expect(pop.textContent).toContain('Codex · gpt-6.2-sol');
    expect(pop.textContent).toContain('实时解码速率');
    expect(pop.textContent).toContain('解码均速 (不含首字)');
    expect(pop.textContent).toContain('端到端吞吐 (含首字)');
    expect(pop.textContent).toContain('纯解码耗时');
    expect(pop.textContent).toContain('58.4 tok/s');
    expect(pop.textContent).toContain('54.1 tok/s');
    expect(pop.textContent).toContain('49.3 tok/s');
    expect(pop.textContent).toContain('74.2 tok/s');
    expect(pop.textContent).toContain('450 tok (精确)');
    expect(pop.textContent).toContain('0.82s');
    expect(pop.textContent).toContain('8.3s');

    act(() => {
      root.render(<ModelTpsBadge tps={streamingSnap} alwaysVisible showLabel compact />);
    });
    expect(container.querySelector('.v3-tps-pill-btn')?.textContent).toContain('TPS 58.4 t/s');

    act(() => root.unmount());
  });

  it('always displays explicit TPS inline in WorkingStatusRow (both waiting and streaming) and in AssistantMessageActions', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    // Waiting state while running still shows explicit `TPS 等待首字…`
    act(() => {
      root.render(<WorkingStatusRow isRunning={true} liveTps={null} />);
    });
    const waitEl = container.querySelector('.v3-working-tps');
    expect(waitEl).toBeTruthy();
    expect(waitEl?.className).toContain('is-waiting');
    expect(waitEl?.textContent).toBe('TPS 等待首字…');

    // Live streaming shows TPS + output token count
    const liveTps: ModelTpsSnapshot = {
      taskId: 't_claude',
      modelKey: 'claude::native::opus',
      harness: 'claude',
      model: 'opus',
      channelId: null,
      phase: 'streaming',
      currentTps: 42.6,
      peakTps: 48.0,
      averageTps: 40.2,
      effectiveTps: 37.1,
      outputTokens: 180,
      exactTokens: false,
      activeDecodeMs: 4200,
      ttftMs: 650,
      updatedAtMs: Date.now(),
    };
    act(() => {
      root.render(
        <WorkingStatusRow
          isRunning={true}
          latestReasoningText="**正在分析代码结构**"
          liveTps={liveTps}
        />,
      );
    });
    const streamEl = container.querySelector('.v3-working-tps');
    expect(streamEl?.className).toContain('is-streaming');
    expect(streamEl?.textContent).toBe('TPS 42.6 tok/s · ~180 tok');

    // Completed turn meta shows turnDuration + TPS + dayTime
    act(() => {
      root.render(
        <AssistantMessageActions
          blockId="a1"
          text="Done."
          isLatest={true}
          isTaskMode={true}
          turnDuration="12s"
          turnTps="42.6 tok/s"
          dayTime={{ short: '12:26', full: '2026-12-21 12:26:00' }}
          onScrollToTop={vi.fn()}
        />,
      );
    });
    expect(container.querySelector('.v3-msg-act-meta')?.textContent).toBe(
      '12s · TPS 42.6 tok/s · 12:26',
    );

    act(() => root.unmount());
  });

  it('shows live per-session TPS tag directly on running session rows in ThreadSidebar', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const sessions: UnifiedSessionItem[] = [
      {
        key: 'tsk:t_run',
        kind: 'task',
        id: 't_run',
        hostId: 'h1',
        harness: 'codex',
        title: 'Live Streaming Session',
        subtitle: 'CC-AGENT',
        projectId: 'p1',
        projectLabel: 'CC-AGENT',
        status: 'running',
        activeWriting: true,
        pinned: false,
        pinOrder: 0,
        unread: false,
        lifecycleState: 'active',
        snoozedUntil: null,
        updatedAt: NOW_ISO,
        originKind: 'managed',
      },
    ];

    const sessionTpsByTaskId: Record<string, ModelTpsSnapshot> = {
      t_run: {
        taskId: 't_run',
        modelKey: 'codex::native::gpt-6.2-sol',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        channelId: null,
        phase: 'streaming',
        currentTps: 63.5,
        peakTps: 70.1,
        averageTps: 61.0,
        effectiveTps: 57.0,
        outputTokens: 320,
        exactTokens: false,
        activeDecodeMs: 5200,
        ttftMs: 410,
        updatedAtMs: Date.now(),
      },
    };

    act(() => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={sessions}
          sessionTpsByTaskId={sessionTpsByTaskId}
          selection={{ kind: 'task', id: 't_run' }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );
    });

    const tpsTag = container.querySelector('.v3-thread-tps');
    expect(tpsTag).toBeTruthy();
    expect(tpsTag?.className).toContain('is-streaming');
    expect(tpsTag?.textContent).toBe('TPS 63.5');

    act(() => root.unmount());
  });
});
