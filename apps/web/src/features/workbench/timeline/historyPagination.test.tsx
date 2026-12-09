// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationTimeline, type TimelineBlock } from '../ConversationTimeline';
import { computeNewlyAppendedIds } from './useTimelineFollow';

function makePair(turn: number): TimelineBlock[] {
  return [
    {
      type: 'message',
      id: `hist-m-ext:0:${turn * 2}`,
      role: 'user',
      text: `用户问题 #${turn}`,
      timestamp: new Date(Date.parse('2026-12-09T01:00:00Z') + turn * 2000).toISOString(),
    },
    {
      type: 'message',
      id: `hist-m-ext:0:${turn * 2 + 1}`,
      role: 'assistant',
      text: `助手回答 #${turn}`,
      phase: 'final_answer',
      timestamp: new Date(Date.parse('2026-12-09T01:00:00Z') + turn * 2000 + 1000).toISOString(),
    },
  ];
}

describe('Timeline upward history loading, scroll anchoring & prepend-safe follow', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('computeNewlyAppendedIds ignores prepended historical IDs and detects only tail appends', () => {
    expect(computeNewlyAppendedIds(['m-5', 'm-6'], ['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6'])).toEqual([]);
    expect(computeNewlyAppendedIds(['m-5', 'm-6'], ['m-5', 'm-6', 'm-7'])).toEqual(['m-7']);
    expect(
      computeNewlyAppendedIds(['m-5', 'm-6'], ['m-1', 'm-2', 'm-5', 'm-6', 'm-7', 'm-8']),
    ).toEqual(['m-7', 'm-8']);
    expect(computeNewlyAppendedIds([], ['m-5', 'm-6'])).toEqual([]);
  });

  it('triggers onLoadMoreHistory on upward scroll/wheel/button, preserves scrollTop anchor without unread false alarm, and still tracks tail appends', async () => {
    let mockScrollHeight = 600;
    const mockClientHeight = 300;
    const loadSpy = vi.fn();

    let appendTailMessage!: () => void;

    function Harness() {
      const [blocks, setBlocks] = useState<TimelineBlock[]>(() => [...makePair(4), ...makePair(5)]);
      const [hasMore, setHasMore] = useState(true);
      const [loadedOlder, setLoadedOlder] = useState(false);

      appendTailMessage = () => {
        setBlocks((prev) => [...prev, ...makePair(6)]);
      };

      const onLoadMore = async () => {
        loadSpy();
        // Simulate prepending 2 older turns causing scrollHeight to grow by +500px
        mockScrollHeight += 500;
        setBlocks((prev) => [...makePair(2), ...makePair(3), ...prev]);
        setHasMore(false);
        setLoadedOlder(true);
        return true;
      };

      return (
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          threadKey="ext:demo-hist"
          harness="codex"
          emptyText="empty"
          hasMoreHistory={hasMore}
          hasLoadedOlderHistory={loadedOlder}
          onLoadMoreHistory={onLoadMore}
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />
      );
    }

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<Harness />);
    });

    const scrollEl = container.querySelector('.v3-timeline-scroll') as HTMLDivElement;
    expect(scrollEl).toBeTruthy();

    Object.defineProperty(scrollEl, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    });
    Object.defineProperty(scrollEl, 'clientHeight', {
      configurable: true,
      get: () => mockClientHeight,
    });

    // Top load button is visible while hasMoreHistory=true
    const loadBtn = container.querySelector('.v3-history-btn') as HTMLButtonElement;
    expect(loadBtn).toBeTruthy();
    expect(loadBtn.textContent).toContain('加载更早的历史消息');

    // Simulate user scrolling up close to the top (scrollTop = 40px <= 160px)
    scrollEl.scrollTop = 300; // start at bottom
    act(() => {
      scrollEl.dispatchEvent(new Event('scroll'));
    });

    await act(async () => {
      scrollEl.scrollTop = 40;
      scrollEl.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
    });

    expect(loadSpy).toHaveBeenCalledTimes(1);
    // Anchor restored: prevScrollTop (40) + heightDelta (500) = 540
    expect(scrollEl.scrollTop).toBe(540);
    // Older turns are rendered in DOM
    expect(container.textContent).toContain('用户问题 #2');
    expect(container.textContent).toContain('助手回答 #3');
    // End-of-history divider appears once hasMore=false & hasLoadedOlderHistory=true
    expect(container.textContent).toContain('已加载全部历史消息');
    // Prepended history MUST NOT trigger unread marker or "新消息" pill
    expect(container.querySelector('.v3-unread-marker')).toBeNull();
    const jumpBtnAfterPrepend = container.querySelector('.v3-jump-bottom-btn');
    expect(jumpBtnAfterPrepend?.textContent).not.toContain('条新消息');

    // Now simulate a live new assistant message arriving at the tail while scrolled away from bottom
    await act(async () => {
      appendTailMessage();
      await Promise.resolve();
    });

    const jumpBtnAfterAppend = container.querySelector('.v3-jump-bottom-btn');
    expect(jumpBtnAfterAppend?.textContent).toContain('1 条新消息');
    expect(container.querySelector('.v3-unread-marker')).toBeTruthy();

    act(() => {
      root.unmount();
    });
  });

  it('triggers onLoadMoreHistory on upward wheel gesture when already at scrollTop=0 (short viewport / Zen mode)', async () => {
    const loadSpy = vi.fn(async () => false);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <ConversationTimeline
          blocks={makePair(5)}
          viewMode="zen"
          threadKey="ext:short-zen"
          harness="claude"
          emptyText="empty"
          hasMoreHistory={true}
          onLoadMoreHistory={loadSpy}
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });

    const scrollEl = container.querySelector('.v3-timeline-scroll') as HTMLDivElement;
    scrollEl.scrollTop = 0;

    await act(async () => {
      scrollEl.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
      await Promise.resolve();
    });

    expect(loadSpy).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
  });
});
