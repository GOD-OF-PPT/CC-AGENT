// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostItem, ProjectItem, TaskItem } from '../../lib/api';
import { ThreadSidebar } from './ThreadSidebar';
import type { UnifiedSessionItem } from './sessionGrouping';

const NOW_ISO = '2026-12-30T00:10:00.000Z';

function mockFinePointerDesktop() {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });
  window.matchMedia = vi.fn((q: string) => ({
    matches: q.includes('hover: hover') || q.includes('pointer: fine') || q.includes('min-width'),
    media: q,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

const HOST: HostItem = {
  id: 'h1',
  name: 'MacBook',
  os: 'darwin',
  arch: 'arm64',
  version: '0.4.37',
  online: true,
  lastSeenAt: NOW_ISO,
  lastAckSeq: 1,
  metrics: {},
  clis: [{ kind: 'codex', installed: true, version: '1.0.0' }],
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

function makeItem(overrides: Partial<UnifiedSessionItem> = {}): UnifiedSessionItem {
  return {
    key: 'task:t1',
    kind: 'task',
    id: 't1',
    hostId: 'h1',
    projectId: 'p1',
    projectLabel: 'CC-AGENT',
    harness: 'codex',
    title: '优化会话侧栏视觉与交互一致性',
    subtitle: 'CC-AGENT',
    updatedAt: NOW_ISO,
    status: 'completed',
    lifecycleState: 'active',
    pinned: false,
    pinOrder: null,
    unread: false,
    originKind: 'managed',
    task: { id: 't1', branchName: 'feat/visual-v0' } as TaskItem,
    ...overrides,
  };
}

describe('ThreadSidebar Design Language v0 & Batch 2/3 Consistency', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    mockFinePointerDesktop();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('unifies snooze options and core actions across inline menu, desktop context menu, and action sheet (B1 & B2)', () => {
    const failedSession = makeItem({
      key: 'task:t-fail',
      id: 't-fail',
      status: 'failed',
      unread: true,
    });
    const onSnoozeSession = vi.fn();
    const onRestartThread = vi.fn();
    const onOpenNewTask = vi.fn();

    act(() => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={[failedSession]}
          selection={{ kind: 'task', id: 't-fail' }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onRenameSession={vi.fn()}
          onSnoozeSession={onSnoozeSession}
          onRestartThread={onRestartThread}
          onOpenNewTask={onOpenNewTask}
        />,
      );
    });

    const row = container.querySelector('.v3-thread-row') as HTMLElement;
    expect(row).toBeTruthy();

    // 1. Explicit thread actions expose all three snooze presets
    const card = row.parentElement!;
    act(() => card.querySelector<HTMLButtonElement>('.v3-thread-more-btn')!.click());
    const inlineSnoozeBtn = card.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement;
    act(() => {
      inlineSnoozeBtn.click();
    });
    const inlineMenuText = document.querySelector('.v3-snooze-menu')?.textContent ?? '';
    expect(inlineMenuText).toContain('延后 1 小时');
    expect(inlineMenuText).toContain('明天 09:00');
    expect(inlineMenuText).toContain('无限期延后');

    // 2. Desktop right-click context menu has all 3 snooze presets + restart + new in project + copy branch
    act(() => {
      row.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 120 }),
      );
    });
    const ctxText = document.querySelector('.v3-thread-ctx-menu')?.textContent ?? '';
    expect(ctxText).toContain('在此项目新建会话');
    expect(ctxText).toContain('复制分支名');
    expect(ctxText).toContain('重启并恢复会话');
    expect(ctxText).toContain('延后 1 小时');
    expect(ctxText).toContain('明天 09:00');
    expect(ctxText).toContain('无限期延后');

    // 3. Keyboard ContextMenu opens action sheet with matching actions (new in project, copy branch, restart, 3 snooze presets)
    act(() => {
      row.dispatchEvent(new KeyboardEvent('keydown', { key: 'ContextMenu', bubbles: true }));
    });
    const sheetText = document.querySelector('.v3-thread-action-sheet')?.textContent ?? '';
    expect(sheetText).toContain('在此项目新建会话');
    expect(sheetText).toContain('复制分支名');
    expect(sheetText).toContain('重启并恢复会话');
    expect(sheetText).toContain('延后 1 小时');
    expect(sheetText).toContain('延后至明天 09:00');
    expect(sheetText).toContain('无限期延后');
  });

  it('requires two-step inline confirmation for batch settle on desktop as well as touch (B3)', () => {
    vi.useFakeTimers();
    const completedItem = makeItem({ status: 'completed' });
    const onBatchSettleCompleted = vi.fn();

    act(() => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={[completedItem]}
          selection={{ kind: 'new', projectId: null }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
          onBatchSettleCompleted={onBatchSettleCompleted}
        />,
      );
    });

    // Open filter disclosure
    const filterToggle = container.querySelector('.cc-desktop-filter-toggle') as HTMLButtonElement;
    act(() => {
      filterToggle.click();
    });

    const batchBtn = container.querySelector('.v3-rail-batch-btn') as HTMLButtonElement;
    expect(batchBtn.textContent).toContain('清理已完成');

    // First click on desktop arms confirmation instead of firing immediately
    act(() => {
      batchBtn.click();
    });
    expect(onBatchSettleCompleted).not.toHaveBeenCalled();
    expect(batchBtn.textContent).toContain('确认清理 (1)？');

    // Second click within 3500ms executes
    act(() => {
      batchBtn.click();
    });
    expect(onBatchSettleCompleted).toHaveBeenCalledTimes(1);
  });

  it('persists section collapse state across mounts in localStorage (B4)', () => {
    const activeItem = makeItem({ key: 'task:a1', id: 'a1', status: 'completed' });
    const settledItem = makeItem({
      key: 'task:s1',
      id: 's1',
      lifecycleState: 'settled',
      title: '已结案历史会话',
    });

    const renderSidebar = () =>
      root.render(
        <ThreadSidebar
          collapsed={false}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={[activeItem, settledItem]}
          selection={{ kind: 'new', projectId: null }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );

    act(() => {
      renderSidebar();
    });

    // Settled section starts collapsed by default
    const settledHead = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-rail-section-head'),
    ).find((b) => b.textContent?.includes('已结案'))!;
    expect(settledHead.getAttribute('aria-expanded')).toBe('false');

    // Expand settled section
    act(() => {
      settledHead.click();
    });
    expect(settledHead.getAttribute('aria-expanded')).toBe('true');

    // Remount fresh component and verify expansion persisted
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    act(() => {
      renderSidebar();
    });
    const remountedHead = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.v3-rail-section-head'),
    ).find((b) => b.textContent?.includes('已结案'))!;
    expect(remountedHead.getAttribute('aria-expanded')).toBe('true');
  });

  it('omits deprecated pending inbox controls, keeps refresh error retry when rows exist, and marks sidebar inert when collapsed (B6, C4)', async () => {
    const attentionItem = makeItem({
      key: 'task:att',
      id: 'att',
      status: 'waiting_approval',
      unread: true,
    });
    const onRetrySessions = vi.fn().mockResolvedValue(undefined);

    act(() => {
      root.render(
        <ThreadSidebar
          collapsed={false}
          sessionsReady={true}
          sessionsError="同步增量会话超时"
          onRetrySessions={onRetrySessions}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={[attentionItem]}
          selection={{ kind: 'new', projectId: null }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );
    });

    // Deprecated Pending Inbox badge/triage bar are absent while needs_you bucket still surfaces attention sessions
    expect(container.querySelector('.cc-sidebar-inbox-badge')).toBeNull();
    expect(container.querySelector('.v3-inbox-triage-bar')).toBeNull();
    expect(container.querySelectorAll('.sec-needs_you .v3-thread-row')).toHaveLength(1);

    // B6: Refresh error retry button is shown in count slot even though rows already exist
    const retryBtn = container.querySelector('.cc-sidebar-refresh-error-btn') as HTMLButtonElement;
    expect(retryBtn).toBeTruthy();
    expect(retryBtn.textContent).toContain('刷新失败 · 重试');
    await act(async () => {
      retryBtn.click();
    });
    expect(onRetrySessions).toHaveBeenCalledTimes(1);

    // Filter disclosure toggle expands the filter panel without rendering pending inbox triage controls
    const filterToggle = container.querySelector('.cc-desktop-filter-toggle') as HTMLButtonElement;
    act(() => {
      filterToggle.click();
    });
    expect(container.querySelector('.session-filters')?.hasAttribute('hidden')).toBe(false);
    expect(container.querySelector('.v3-inbox-triage-bar')).toBeNull();

    // C4: Collapsed sidebar sets aria-hidden and inert
    act(() => {
      root.render(
        <ThreadSidebar
          collapsed={true}
          hosts={[HOST]}
          currentHost={HOST}
          projects={[PROJECT]}
          unifiedSessions={[attentionItem]}
          selection={{ kind: 'new', projectId: null }}
          onSelectSession={vi.fn()}
          onTogglePin={vi.fn()}
          onToggleSettle={vi.fn()}
        />,
      );
    });
    const aside = container.querySelector('aside.session-rail') as HTMLElement;
    expect(aside.getAttribute('aria-hidden')).toBe('true');
    expect(aside.hasAttribute('inert')).toBe(true);
  });
});
