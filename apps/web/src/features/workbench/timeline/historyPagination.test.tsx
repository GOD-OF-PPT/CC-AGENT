// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTimelineBlocks, ConversationTimeline, type TimelineBlock } from '../ConversationTimeline';
import { insertLiveEvent, liveEventId, mergeTimelineEvents, type TaskEventItem } from './timelineModel';
import {
  captureReadingAnchor,
  computeNewlyAppendedIds,
  isInnerScrollableHandlingGesture,
  restoreReadingAnchor,
  TimelineHydrationContext,
} from './useTimelineFollow';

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
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('locks wheel and button pagination immediately and shows loading only after 150 ms', async () => {
    vi.useFakeTimers();
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    let finish!: (added: boolean) => void;
    const load = vi.fn(() => new Promise<boolean>((resolve) => { finish = resolve; }));
    act(() => root.render(
      <ConversationTimeline
        blocks={makePair(5)}
        viewMode="zen"
        threadKey="history-delay"
        harness="claude"
        emptyText="empty"
        hasMoreHistory
        historyError="读页失败"
        onLoadMoreHistory={load}
        onOpenFilePath={vi.fn()}
        onZoomImage={vi.fn()}
      />,
    ));
    const button = () => container.querySelector<HTMLButtonElement>('.v3-history-btn')!;
    const scroll = container.querySelector('.v3-timeline-scroll')!;
    const loading = () => container.querySelector('.v3-history-bar.is-loading');
    act(() => {
      button().click();
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 }));
      button().click();
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(button().disabled).toBe(true);
    act(() => { vi.advanceTimersByTime(149); });
    expect(loading()).toBeNull();
    await act(async () => { finish(false); });
    expect(button().disabled).toBe(false);
    expect(button().textContent).toBe('重试加载');
    expect(loading()).toBeNull();

    act(() => { button().click(); });
    act(() => { vi.advanceTimersByTime(150); });
    expect(loading()?.textContent).toContain('正在加载更早的历史消息');
    await act(async () => { finish(false); });
    expect(loading()).toBeNull();
    act(() => root.unmount());
  });

  it('computeNewlyAppendedIds ignores prepended historical IDs and detects only tail appends', () => {
    expect(computeNewlyAppendedIds(['m-5', 'm-6'], ['m-1', 'm-2', 'm-3', 'm-4', 'm-5', 'm-6'])).toEqual([]);
    expect(computeNewlyAppendedIds(['m-5', 'm-6'], ['m-5', 'm-6', 'm-7'])).toEqual(['m-7']);
    expect(
      computeNewlyAppendedIds(['m-5', 'm-6'], ['m-1', 'm-2', 'm-5', 'm-6', 'm-7', 'm-8']),
    ).toEqual(['m-7', 'm-8']);
    expect(computeNewlyAppendedIds([], ['m-5', 'm-6'])).toEqual([]);
  });

  it('keeps the end of a visible answer in view when filling a gap shortens it to commentary', () => {
    const scroll = document.createElement('div');
    const message = document.createElement('article');
    message.dataset.blockId = 'hist-m-m2';
    scroll.append(message);
    scroll.scrollTop = 294;
    let height = 374;
    vi.spyOn(message, 'getBoundingClientRect').mockImplementation(() => {
      const top = -scroll.scrollTop;
      return { top, bottom: top + height, height } as DOMRect;
    });

    const anchor = captureReadingAnchor(scroll);
    expect(anchor.blockId).toBe('hist-m-m2');
    height = 346;
    expect(restoreReadingAnchor(scroll, anchor)).toBe(true);
    expect(message.getBoundingClientRect().bottom).toBe(80);
    height = 258;
    expect(restoreReadingAnchor(scroll, anchor)).toBe(true);
    expect(message.getBoundingClientRect().bottom).toBe(80);
    expect(captureReadingAnchor(scroll).blockId).toBe(anchor.blockId);
  });

  it('restores the same block and offset across task and external threads, including a pending jump', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const blocks = [...makePair(2), ...makePair(3), ...makePair(4)];
    const show = (threadKey: string, items: TimelineBlock[], loading = false) => act(() => {
      root.render(
        <ConversationTimeline
          blocks={items}
          viewMode="showAll"
          threadKey={threadKey}
          harness="codex"
          emptyText="empty"
          loading={loading}
          onOpenFilePath={vi.fn()}
          onZoomImage={vi.fn()}
        />,
      );
    });
    show('task:a', blocks);
    const scroll = container.querySelector<HTMLDivElement>('.v3-timeline-scroll')!;
    const nodes = () => Array.from(scroll.querySelectorAll<HTMLElement>('[data-block-id]'));
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => nodes().length * 100 },
      clientHeight: { get: () => 180 },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this === scroll ? 0 : nodes().indexOf(this) * 100 - scroll.scrollTop;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    });
    const read = (top: number) => act(() => {
      scroll.scrollTop = top;
      scroll.dispatchEvent(new Event('scroll'));
    });
    const offset = (id: string) => nodes().find((node) => node.dataset.blockId === id)!.getBoundingClientRect().top;
    const blockId = blocks[2].id;
    read(237);
    const start = offset(blockId);
    expect(start).toBe(-37);
    show('ext:a', blocks);
    read(128);
    show('task:a', [], true);
    const withOlder = [...makePair(1), ...blocks];
    show('task:a', withOlder);
    expect(Math.abs(offset(blockId) - start)).toBeLessThanOrEqual(2);
    expect(container.querySelector('.v3-unread-marker')).toBeNull();
    const tail = withOlder.at(-1)!;
    for (let i = 1; i <= 20; i++) {
      show('task:a', [...withOlder.slice(0, -1), { ...tail, text: '片段'.repeat(i) } as TimelineBlock]);
    }
    expect(container.querySelector('.v3-unread-marker')).toBeNull();
    show('task:a', [...withOlder, ...makePair(5)]);
    expect(container.querySelector('.v3-jump-bottom-btn')?.textContent).toContain('1 条新消息');
    expect(Math.abs(offset(blockId) - start)).toBeLessThanOrEqual(2);
    vi.useFakeTimers();
    act(() => container.querySelector<HTMLButtonElement>('.v3-jump-bottom-btn')!.click());
    show('ext:a', blocks);
    act(() => vi.advanceTimersByTime(800));
    expect(scroll.scrollTop).toBe(128);
    show('task:a', withOlder);
    expect(container.querySelector('.v3-jump-bottom-btn')).toBeNull();
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(scroll.scrollHeight - scroll.clientHeight);
    read(110);
    read(scroll.scrollHeight - scroll.clientHeight - 25);
    expect(container.querySelector('.v3-jump-bottom-btn')).toBeNull();
    show('task:a', [...withOlder.slice(0, -1), { ...tail, text: '多一段文字，同一行' } as TimelineBlock]);
    act(() => vi.advanceTimersByTime(32));
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(scroll.scrollHeight - scroll.clientHeight);
    act(() => root.unmount());
    vi.useRealTimers();
  });

  it.each([false, true])('keeps the paging anchor through a tail arrival and older history, user moved: %s', async (moves) => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const blocks = [...makePair(2), ...makePair(3), ...makePair(4)];
    let complete!: () => void;
    const load = vi.fn(() => new Promise<boolean>((resolve) => {
      complete = () => resolve(true);
    }));
    const show = (items: TimelineBlock[], loadingMoreHistory = false) => act(() => root.render(
      <ConversationTimeline
        blocks={items}
        threadKey="task:delayed"
        viewMode="showAll"
        harness="codex"
        hasMoreHistory
        loadingMoreHistory={loadingMoreHistory}
        onLoadMoreHistory={load}
        emptyText=""
        onOpenFilePath={vi.fn()}
        onZoomImage={vi.fn()}
      />,
    ));
    show(blocks);
    const el = container.querySelector<HTMLDivElement>('.v3-timeline-scroll')!;
    const nodes = () => Array.from(el.querySelectorAll<HTMLElement>('[data-block-id]'));
    Object.defineProperties(el, {
      scrollHeight: { get: () => nodes().length * 100 },
      clientHeight: { get: () => 180 },
    });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = this === el ? 0 : nodes().indexOf(this) * 100 - el.scrollTop;
      return { top, bottom: top + 100, height: 100 } as DOMRect;
    });
    const scrollTo = (top: number) => act(() => {
      el.scrollTop = top;
      el.dispatchEvent(new Event('scroll'));
    });
    scrollTo(420);
    scrollTo(120);
    expect(load).toHaveBeenCalledTimes(1);
    show(blocks, true);
    const updated = [...blocks, ...makePair(5)];
    show(updated, true);
    if (moves) scrollTo(246);
    const top = moves ? 246 : 120;
    expect(el.scrollTop).toBe(top);
    await act(async () => {
      complete();
      show([...makePair(0), ...makePair(1), ...updated]);
    });
    expect(Math.abs(el.scrollTop - (top + 400))).toBeLessThanOrEqual(2);
    expect(container.querySelector('.v3-jump-bottom-btn')?.textContent).toContain('1 条新消息');
    expect(container.querySelectorAll('.v3-unread-marker')).toHaveLength(1);
    act(() => root.unmount());
  });

  it('treats expanded WorkSpan reasoning scroll body as an inner scroller for follow and pagination gestures', () => {
    const root = document.createElement('div');
    const scrollBody = document.createElement('div');
    scrollBody.className = 'v3-reasoning-body-scroll';
    const paragraph = document.createElement('p');
    scrollBody.appendChild(paragraph);
    root.appendChild(scrollBody);

    Object.defineProperties(scrollBody, {
      scrollHeight: { configurable: true, value: 700 },
      clientHeight: { configurable: true, value: 340 },
      scrollTop: { configurable: true, writable: true, value: 120 },
    });

    expect(isInnerScrollableHandlingGesture(paragraph, root, 0, 40)).toBe(true);
    expect(isInnerScrollableHandlingGesture(paragraph, root, 0, -40)).toBe(true);

    scrollBody.scrollTop = 0;
    expect(isInnerScrollableHandlingGesture(paragraph, root, 0, 40)).toBe(false);
  });

  it('moves the unread marker through a late first delta and hydration without counting either twice', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const delta = (seq: number, text: string): TaskEventItem => ({
      id: liveEventId('ses_1', seq),
      sessionId: 'ses_1',
      eventType: 'message',
      seq,
      payload: { role: 'assistant', text, delta: true },
      createdAt: '2026-12-09T01:00:14.000Z',
    });
    const late = delta(11, '甲');
    const firstArrival = delta(12, '乙');
    const render = (events: TaskEventItem[], aliases?: ReadonlyMap<string, string>, prepend = false) => {
      const blocks = buildTimelineBlocks({ liveEvents: events, harness: 'codex' });
      act(() => root.render(
        <TimelineHydrationContext.Provider value={aliases}>
          <ConversationTimeline
            blocks={[...(prepend ? makePair(4) : []), ...makePair(5), ...blocks]}
            viewMode="showAll"
            threadKey="task:stream"
            harness="codex"
            emptyText="empty"
            onOpenFilePath={vi.fn()}
            onZoomImage={vi.fn()}
          />
        </TimelineHydrationContext.Provider>,
      ));
    };
    const markerBody = () => container.querySelector('.v3-unread-marker')?.parentElement?.querySelector('[data-msg-body]');
    const pill = () => container.querySelector('.v3-jump-bottom-btn')?.textContent;
    render([]);
    const scroll = container.querySelector('.v3-timeline-scroll') as HTMLDivElement;
    Object.defineProperties(scroll, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } });
    act(() => {
      scroll.scrollTop = 100;
      scroll.dispatchEvent(new Event('scroll'));
    });
    render([firstArrival]);
    expect(pill()).toContain('1 条新消息');
    expect(markerBody()?.getAttribute('data-msg-body')).toBe(firstArrival.id);
    const filled = insertLiveEvent([firstArrival], late);
    render(filled.events, filled.hydratedIds);
    expect(pill()).toContain('1 条新消息');
    expect(markerBody()?.getAttribute('data-msg-body')).toBe(late.id);
    expect(markerBody()?.textContent).toBe('甲乙');
    expect(scroll.scrollTop).toBe(100);
    const hydrated = mergeTimelineEvents(filled.events, [{
      ...firstArrival,
      id: 'hev_answer',
      payload: { role: 'assistant', text: '甲乙', streamChunkCount: 2 },
    }], filled.hydratedIds);
    render(hydrated.events, hydrated.hydratedIds, true);
    expect(markerBody()?.getAttribute('data-msg-body')).toBe('hev_answer');
    expect(pill()).toContain('1 条新消息');
    expect(scroll.scrollTop).toBe(100);
    render([...hydrated.events, delta(13, '丙')], hydrated.hydratedIds, true);
    expect(markerBody()?.textContent).toBe('甲乙丙');
    expect(pill()).toContain('1 条新消息');
    act(() => root.unmount());
  });

  it('traverses a batched chain of late first deltas in one render without inflating unread count', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const delta = (seq: number, text: string): TaskEventItem => ({
      id: liveEventId('ses_1', seq),
      sessionId: 'ses_1',
      eventType: 'message',
      seq,
      payload: { role: 'assistant', text, delta: true },
      createdAt: '2026-12-09T01:00:14.000Z',
    });
    const render = (events: TaskEventItem[], aliases?: ReadonlyMap<string, string>) => {
      const blocks = buildTimelineBlocks({ liveEvents: events, harness: 'codex' });
      act(() => root.render(
        <TimelineHydrationContext.Provider value={aliases}>
          <ConversationTimeline
            blocks={[...makePair(5), ...blocks]}
            viewMode="showAll"
            threadKey="task:stream-batched"
            harness="codex"
            emptyText="empty"
            onOpenFilePath={vi.fn()}
            onZoomImage={vi.fn()}
          />
        </TimelineHydrationContext.Provider>,
      ));
    };
    const markerBody = () => container.querySelector('.v3-unread-marker')?.parentElement?.querySelector('[data-msg-body]');
    const pill = () => container.querySelector('.v3-jump-bottom-btn')?.textContent;
    render([]);
    const scroll = container.querySelector('.v3-timeline-scroll') as HTMLDivElement;
    Object.defineProperties(scroll, { scrollHeight: { value: 900 }, clientHeight: { value: 300 } });
    act(() => {
      scroll.scrollTop = 100;
      scroll.dispatchEvent(new Event('scroll'));
    });
    const firstArrival = delta(12, '乙');
    render([firstArrival]);
    expect(pill()).toContain('1 条新消息');
    expect(markerBody()?.getAttribute('data-msg-body')).toBe(firstArrival.id);
    // Two earlier deltas arriving in the same React batch form ws_12 -> ws_11 -> ws_10.
    const late11 = insertLiveEvent([firstArrival], delta(11, '甲'));
    const late10 = insertLiveEvent(late11.events, delta(10, '零'), late11.hydratedIds);
    render(late10.events, late10.hydratedIds);
    expect(markerBody()?.getAttribute('data-msg-body')).toBe(liveEventId('ses_1', 10));
    expect(markerBody()?.textContent).toBe('零甲乙');
    expect(pill()).toContain('1 条新消息');
    expect(scroll.scrollTop).toBe(100);
    act(() => root.unmount());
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

  it('keeps the prepend reading anchor when streaming tail blocks arrive before the history page resolves', async () => {
    let mockScrollHeight = 600;
    let appendTail!: () => void;
    let resolveLoad!: (value: boolean) => void;

    function Harness() {
      const [blocks, setBlocks] = useState<TimelineBlock[]>(() => [...makePair(4), ...makePair(5)]);
      const [hasMore, setHasMore] = useState(true);
      appendTail = () => {
        setBlocks((prev) => [...prev, ...makePair(6)]);
      };
      const onLoadMore = () =>
        new Promise<boolean>((resolve) => {
          resolveLoad = (value) => {
            mockScrollHeight += 500;
            setBlocks((prev) => [...makePair(2), ...makePair(3), ...prev]);
            setHasMore(false);
            resolve(value);
          };
        });
      return (
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          threadKey="ext:demo-pending-anchor"
          harness="codex"
          emptyText="empty"
          hasMoreHistory={hasMore}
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
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => mockScrollHeight });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => 300 });
    scrollEl.scrollTop = 40;

    await act(async () => {
      (container.querySelector('.v3-history-btn') as HTMLButtonElement).click();
      await Promise.resolve();
    });

    // Streaming message arrives at the tail while the older history request is still pending.
    await act(async () => {
      appendTail();
      await Promise.resolve();
    });
    expect(scrollEl.scrollTop).toBe(40);

    await act(async () => {
      resolveLoad(true);
      await Promise.resolve();
      await Promise.resolve();
    });

    // Anchor must still be consumed by the actual prepend (+500px height delta).
    expect(scrollEl.scrollTop).toBe(540);
    expect(container.textContent).toContain('用户问题 #2');

    act(() => {
      root.unmount();
    });
  });

  it('releases follow suspension via RAF even when a streaming commit re-renders before the frame', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;
    vi.mocked(window.requestAnimationFrame).mockImplementation((cb: FrameRequestCallback) => {
      const id = ++rafSeq;
      rafQueue.set(id, cb);
      return id;
    });
    vi.mocked(window.cancelAnimationFrame).mockImplementation((id: number) => {
      rafQueue.delete(id);
    });
    const flushRafs = () => {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of entries) cb(16);
    };

    let mockScrollHeight = 600;
    let appendTail!: () => void;
    const loadSpy = vi.fn();

    function Harness() {
      const [blocks, setBlocks] = useState<TimelineBlock[]>(() => makePair(5));
      appendTail = () => {
        setBlocks((prev) => [...prev, ...makePair(6)]);
      };
      const onLoadMore = async () => {
        loadSpy();
        if (loadSpy.mock.calls.length === 1) {
          mockScrollHeight += 500;
          setBlocks((prev) => [...makePair(3), ...makePair(4), ...prev]);
          return true;
        }
        return false;
      };
      return (
        <ConversationTimeline
          blocks={blocks}
          viewMode="showAll"
          threadKey="ext:demo-raf-release"
          harness="codex"
          emptyText="empty"
          hasMoreHistory={true}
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
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => mockScrollHeight });
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, get: () => 300 });
    act(() => {
      flushRafs();
    });

    await act(async () => {
      (container.querySelector('.v3-history-btn') as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(rafQueue.size).toBeGreaterThan(0);

    // Same-frame streaming commit after anchor restore: must not cancel the release RAF.
    await act(async () => {
      appendTail();
      await Promise.resolve();
    });
    expect(rafQueue.size).toBeGreaterThan(0);
    act(() => {
      flushRafs();
    });

    // After the throttle window, upward scroll must trigger the next history page again.
    await new Promise((resolve) => setTimeout(resolve, 260));
    scrollEl.scrollTop = 0;
    await act(async () => {
      scrollEl.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(loadSpy).toHaveBeenCalledTimes(2);

    act(() => {
      root.unmount();
    });
  });

  it('renders skipped async questions as skipped receipts instead of reopening answer controls', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'ev-user-skip',
          seq: 1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '请确认是否继续' },
          createdAt: '2026-12-09T01:00:00Z',
        },
        {
          id: 'ev-q-skip',
          seq: 2,
          sessionId: 's1',
          eventType: 'tool_call',
          payload: {
            toolName: 'AskUserQuestion',
            category: 'question',
            summary: 'AskUserQuestion',
            callId: 'call-q-skip',
            questionDelivery: 'async',
            questions: [
              { header: '确认', question: '继续执行？', options: [{ label: '继续' }, { label: '停止' }] },
            ],
          },
          createdAt: '2026-12-09T01:00:01Z',
        },
      ],
    });
    const questionBlock = blocks.find((b) => b.type === 'question');
    expect(questionBlock).toBeTruthy();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const renderWith = (skipped: readonly string[]) => {
      act(() => {
        root.render(
          <ConversationTimeline
            blocks={blocks}
            viewMode="showAll"
            threadKey="task:skip-question"
            harness="codex"
            emptyText="empty"
            skippedQuestionBlockIds={skipped}
            onSendDirect={vi.fn(async () => {})}
            onOpenFilePath={vi.fn()}
            onZoomImage={vi.fn()}
          />,
        );
      });
    };

    renderWith([]);
    expect(container.textContent).toContain('提交回答');
    renderWith([questionBlock!.id]);

    expect(container.querySelector('.v3-question-receipt.status-skipped')?.textContent).toContain('已跳过');
    expect(container.textContent).not.toContain('提交回答');

    act(() => {
      root.unmount();
    });
  });
});
