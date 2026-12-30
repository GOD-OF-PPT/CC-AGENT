import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tasksApi } from '../../lib/api';
import { isIosStandalonePwa, useBackDismiss } from '../../lib/mobileTouch';
import { ConversationTimeline, type TimelineBlock } from './ConversationTimeline';
import { RightInspectorDock } from './RightInspectorDock';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Mobile PWA Sidebar Switch Crash & White-Screen Regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('skips pushState and history.back() in iOS Standalone Home-Screen PWA so drawer close never pops past root to white screen', () => {
    vi.useFakeTimers();
    const origInnerW = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    Object.defineProperty(window.navigator, 'standalone', {
      configurable: true,
      value: true,
    });
    const pushSpy = vi.spyOn(window.history, 'pushState');
    const backSpy = vi.spyOn(window.history, 'back').mockImplementation(() => {});

    function PwaDrawerHarness() {
      const [open, setOpen] = useState(true);
      useBackDismiss(open, () => setOpen(false), 'mobile-sidebar-drawer');
      return (
        <button type="button" data-testid="select-session" onClick={() => setOpen(false)}>
          select
        </button>
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      expect(isIosStandalonePwa()).toBe(true);
      act(() => root.render(<PwaDrawerHarness />));
      expect(pushSpy).not.toHaveBeenCalled();

      act(() => {
        (container.querySelector('[data-testid="select-session"]') as HTMLButtonElement).click();
      });
      act(() => {
        vi.advanceTimersByTime(120);
      });
      expect(backSpy).not.toHaveBeenCalled();
      act(() => root.unmount());
    } finally {
      Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: origInnerW });
      Object.defineProperty(window.navigator, 'standalone', {
        configurable: true,
        value: undefined,
      });
    }
  });

  it('does not fetch /files or /diff while RightInspectorDock is hidden on mobile session switches, and loads once when opened', async () => {
    const filesSpy = vi.spyOn(tasksApi, 'files').mockResolvedValue({
      items: [{ path: 'src/index.ts', isDir: false, size: 120 }],
    });
    const diffSpy = vi.spyOn(tasksApi, 'diff').mockResolvedValue({
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    const makeTask = (id: string) =>
      ({
        id,
        projectId: 'prj_1',
        hostId: 'hst_1',
        title: `Task ${id}`,
        description: '',
        status: 'review',
        mode: 'worktree',
        branchName: `fix/${id}`,
        worktreePath: `/tmp/${id}`,
        baseBranch: 'main',
        harness: 'codex',
        channelId: null,
        model: 'gpt-5.4',
        effort: 'high',
        permissionLevel: 'full_auto',
        queueOrder: 0,
        queuedOffline: false,
        source: 'web',
        sourceRef: null,
        prUrl: null,
        prNumber: null,
        autoSwitchEnabled: false,
        safeReturnEnabled: false,
        watchdogEnabled: false,
        goal: null,
        originalHarness: null,
        originalChannelId: null,
        originalModel: null,
        imageBudgetLimit: 5,
        parentTaskId: null,
        role: null,
        teamTemplateId: null,
        lifecycleState: 'active',
        pinnedAt: null,
        pinOrder: null,
        lastVisitedAt: null,
        originKind: 'managed',
        originExternalId: null,
        stagedSwitch: null,
        preparedHandoff: null,
        collaborationMode: 'default',
        anchoredHarnesses: [],
        archivedAt: null,
        createdAt: '2026-12-30T00:00:00Z',
        updatedAt: '2026-12-30T00:00:00Z',
      }) as any;

    const baseDockProps = {
      onTabChange: () => {},
      onCollapse: () => {},
      hosts: [],
      selectedHostId: 'hst_1',
      tasks: [],
      ws: null,
      theme: 'dark' as const,
      onSelectHost: () => {},
      onRefreshDetail: async () => {},
      onOpenFullDiff: () => {},
      onSelectTask: () => {},
    };

    try {
      await act(async () => {
        root.render(
          <RightInspectorDock
            {...baseDockProps}
            hidden={true}
            activeTab="files"
            target={{ kind: 'task', task: makeTask('t_1'), detail: null, project: null }}
          />,
        );
      });
      await act(async () => {
        root.render(
          <RightInspectorDock
            {...baseDockProps}
            hidden={true}
            activeTab="diff"
            target={{ kind: 'task', task: makeTask('t_2'), detail: null, project: null }}
          />,
        );
      });
      expect(filesSpy).not.toHaveBeenCalled();
      expect(diffSpy).not.toHaveBeenCalled();

      // Opening the Files inspector loads files exactly once
      await act(async () => {
        root.render(
          <RightInspectorDock
            {...baseDockProps}
            hidden={false}
            activeTab="files"
            target={{ kind: 'task', task: makeTask('t_2'), detail: null, project: null }}
          />,
        );
      });
      expect(filesSpy).toHaveBeenCalledTimes(1);
      expect(filesSpy).toHaveBeenCalledWith('t_2');
      act(() => root.unmount());
    } finally {
      container.remove();
    }
  });

  it('marks timeline message attachments and preview images with loading="lazy" and decoding="async"', () => {
    const blocks: TimelineBlock[] = [
      {
        type: 'message',
        id: 'ev_img_1',
        role: 'user',
        text: '请看截图',
        timestamp: '2026-12-30T09:00:00Z',
        attachments: [
          {
            name: 'mobile.png',
            mimeType: 'image/png',
            dataUrl: '/api/tasks/t_1/events/ev_img_1/attachments/0',
          },
        ],
        images: [
          {
            mimeType: 'image/png',
            dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
          },
        ],
      },
    ];

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <ConversationTimeline
            blocks={blocks}
            harness="codex"
            emptyText="暂无消息"
            viewMode="showAll"
            onOpenFilePath={() => {}}
            onZoomImage={() => {}}
          />,
        );
      });
      const imgs = Array.from(container.querySelectorAll('img'));
      expect(imgs.length).toBe(2);
      for (const img of imgs) {
        expect(img.getAttribute('loading')).toBe('lazy');
        expect(img.getAttribute('decoding')).toBe('async');
      }
      act(() => root.unmount());
    } finally {
      container.remove();
    }
  });
});
