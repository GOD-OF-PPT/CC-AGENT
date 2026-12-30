import { describe, expect, it } from 'vitest';
import { buildTimelineBlocks, groupTimelineRenderUnits } from '../ConversationTimeline';
import {
  clearThreadFullDraft,
  loadThreadAttachments,
  loadThreadTextAndChips,
  saveThreadAttachmentsDebounced,
  saveThreadAttachmentsImmediate,
  saveThreadTextAndChips,
} from '../composer/composerDraftStore';
import { findPrecedingCheckpoint } from './MessageActions';
import {
  hasLiveGap,
  insertLiveEvent,
  liveEventId,
  mergeTimelineEvents,
  parseFileLineRef,
  sortEventsChronologically,
  type TaskEventItem,
} from './timelineModel';

function stream(seq: number, sessionId: string | null = 'a', id = liveEventId(sessionId, seq)): TaskEventItem {
  return {
    id, seq, sessionId, eventType: 'message',
    payload: { role: 'assistant', text: String(seq), delta: true },
    createdAt: '2026-12-08T10:00:00.000Z',
  };
}

describe('Live timeline reconciliation', () => {
  it('preserves loaded history and each session’s unacknowledged tail across a stale detail response', () => {
    const history = { ...stream(-1, 'a', 'uev_prompt'), payload: { role: 'user', text: 'prompt' } };
    const first = stream(1, 'a', 'hev_first');
    const other = stream(2, 'b');
    const last = stream(3);
    const fresh = { ...first, seq: 2, payload: { ...first.payload, text: '12', streamChunkCount: 2 } };
    const merged = mergeTimelineEvents([history, first, stream(2), last, other], [fresh]);
    expect(merged.events).toMatchObject([history, fresh, other, last]);
    expect(merged.preservedOlderPrefix).toBe(true);
    expect(merged.hydratedIds.get(liveEventId('a', 2))).toBe(first.id);
    expect(hasLiveGap(merged.events)).toBe(false);
    expect(mergeTimelineEvents(merged.events, [fresh]).events).toEqual(merged.events);
  });

  it('hydrates buffered first-load frames, including a coalesced run, and retains later frames on an empty response', () => {
    const buffered = [stream(1), stream(2), stream(3), stream(-8, null)];
    const persisted = { ...stream(2, 'a', 'hev_merged'), payload: { text: '12', role: 'assistant', streamChunkCount: 2 } };
    const merged = mergeTimelineEvents(buffered, [persisted]);
    expect(merged.events).toMatchObject([buffered[3], persisted, buffered[2]]);
    expect(merged.hydratedIds.get(buffered[0]!.id)).toBe(persisted.id);
    expect(merged.hydratedIds.get(buffered[1]!.id)).toBe(persisted.id);
    expect(insertLiveEvent(merged.events, stream(1)).events).toBe(merged.events);
    expect(mergeTimelineEvents(buffered, []).events).toEqual(buffered);
  });

  it('keeps a buffered hole fill between two standalone persisted messages and detects its absence', () => {
    const snapshot = [10, 12].map((seq) => ({
      ...stream(seq, 'a', `hev_${seq}`),
      payload: { role: 'assistant', text: String(seq), delta: false },
    }));
    expect(hasLiveGap(snapshot)).toBe(true);
    const merged = mergeTimelineEvents([stream(11)], snapshot);
    expect(merged.events).toEqual([snapshot[0], stream(11), snapshot[1]]);
    expect(hasLiveGap(merged.events)).toBe(false);
    expect(mergeTimelineEvents(merged.events, snapshot).events).toEqual(merged.events);
    expect(insertLiveEvent(snapshot, stream(11)).events).toEqual(merged.events);
  });

  it.each([['2', '123'], ['1', '113']])('inserts interleaved A2 (%s) into the projected block as %s', (text, expected) => {
    const persisted = {
      ...stream(3, 'a', 'hev_merged'),
      payload: { text: '13', role: 'assistant', streamChunkCount: 2, streamFirstTextLen: 1 },
    };
    const other = stream(2, 'b');
    other.payload.delta = false;
    const buffered = [stream(1), other, stream(3)];
    const interleaved = mergeTimelineEvents(buffered, [persisted]);
    expect(interleaved.hydratedIds.get(liveEventId('a', 1))).toBe(persisted.id);
    expect(insertLiveEvent(interleaved.events, stream(1)).events).toBe(interleaved.events);
    const refreshed = mergeTimelineEvents(interleaved.events, [persisted], interleaved.hydratedIds);
    const middle = stream(2);
    middle.payload.text = text;
    const filled = insertLiveEvent(refreshed.events, middle, refreshed.hydratedIds);
    const bufferedFill = mergeTimelineEvents([...buffered, middle], [persisted]);
    const stale = mergeTimelineEvents(filled.events, [persisted], filled.hydratedIds);
    for (const { events, hydratedIds } of [filled, bufferedFill, stale]) {
      expect(events).toContainEqual(other);
      const blocks = buildTimelineBlocks({ liveEvents: events, harness: 'codex' });
      const messages = blocks.filter((block) => block.type === 'message');
      expect(messages).toHaveLength(2);
      expect(messages.find((block) => block.id === persisted.id)?.text).toBe(expected);
      expect(messages.find((block) => block.id === other.id)?.text).toBe('2');
      for (const replay of [stream(1), middle, stream(3)]) {
        expect(insertLiveEvent(events, replay, hydratedIds).events).toBe(events);
      }
    }
  });

  it('accepts late fills, isolates equal seqs by session, and rechecks gaps against the merged set', () => {
    const start = [stream(10, 'a', 'hev_10')];
    const jump = insertLiveEvent(start, stream(12));
    expect(jump.gap).toBe(true);
    const other = insertLiveEvent(jump.events, stream(12, 'b'));
    expect(other.gap).toBe(false);
    expect(hasLiveGap(other.events)).toBe(true);
    const filled = insertLiveEvent(other.events, stream(11));
    expect(filled.events.map((event) => event.seq)).toEqual([10, 11, 12, 12]);
    expect(new Set(filled.events.map((event) => event.id)).size).toBe(4);
    expect(hasLiveGap(filled.events)).toBe(false);
    expect(insertLiveEvent(filled.events, stream(11)).events).toBe(filled.events);
    expect(insertLiveEvent(filled.events, stream(12, 'b')).events).toBe(filled.events);
    expect(insertLiveEvent(filled.events, stream(12, null)).events).toHaveLength(5);
    const refreshed = mergeTimelineEvents(jump.events, [start[0]!, stream(11, 'a', 'hev_11')]);
    expect(hasLiveGap(refreshed.events)).toBe(false);
    expect(insertLiveEvent(refreshed.events, stream(14)).gap).toBe(true);
    expect(insertLiveEvent([stream(12)], stream(10)).gap).toBe(true);
  });

  it('computes gaps from coalesced stream spans without cross-session false alarms', () => {
    const first = { ...stream(1, 'a', 'hev_1'), payload: { role: 'assistant', text: '1', delta: false } };
    const coalesced = {
      ...stream(4, 'a', 'hev_4'),
      payload: { role: 'assistant', text: '234', streamChunkCount: 3 },
    };
    const contiguous = { ...stream(5, 'a', 'hev_5'), payload: { role: 'assistant', text: '5', delta: false } };
    const jumped = { ...stream(7, 'a', 'hev_7'), payload: { role: 'assistant', text: '7', delta: false } };
    expect(hasLiveGap([first, coalesced])).toBe(false);
    expect(hasLiveGap([first, coalesced, contiguous])).toBe(false);
    expect(hasLiveGap([first, coalesced, jumped])).toBe(true);
    // Observed stream positions override the chunk-count estimate.
    expect(hasLiveGap([
      first,
      { ...coalesced, streamParts: [{ seq: 3, text: '3' }, { seq: 4, text: '4' }] },
    ])).toBe(true);
    expect(hasLiveGap([contiguous, stream(5, 'b', 'hev_5_b')])).toBe(false);
    expect(liveEventId('ses/1', 9)).not.toBe(liveEventId('ses 1', 9));
  });
});

describe('Stage 2 P0 pure helpers: chronology, file:line parsing & draft isolation', () => {
  it('sorts mixed negative virtual user seqs and positive host seqs chronologically', () => {
    const events = [
      { id: 'u2', seq: -1700000002000, createdAt: '2026-12-08T10:02:00.000Z' },
      { id: 'u1', seq: -1700000001000, createdAt: '2026-12-08T10:00:00.000Z' },
      { id: 'a1', seq: 1, createdAt: '2026-12-08T10:01:00.000Z' },
      { id: 'a2', seq: 2, createdAt: '2026-12-08T10:03:00.000Z' },
    ];
    const sorted = sortEventsChronologically(events);
    expect(sorted.map((e) => e.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('preserves monotonic host seq order when streaming deltas have jittered createdAt timestamps', () => {
    const events = [
      { id: 'u1', seq: -1700000001000, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:00.000Z' },
      { id: 'd62', seq: 62, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.001Z' },
      { id: 'd60', seq: 60, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.004Z' },
      { id: 'd65', seq: 65, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.002Z' },
      { id: 'd61', seq: 61, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.005Z' },
      { id: 'd64', seq: 64, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.003Z' },
      { id: 'd63', seq: 63, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.006Z' },
      { id: 'u2', seq: -1700000002000, sessionId: 'ses_1', createdAt: '2026-12-08T12:39:00.000Z' },
      { id: 'd70', seq: 70, sessionId: 'ses_1', createdAt: '2026-12-08T12:39:01.000Z' },
    ];
    const sorted = sortEventsChronologically(events);
    expect(sorted.map((e) => e.id)).toEqual([
      'u1',
      'd60',
      'd61',
      'd62',
      'd63',
      'd64',
      'd65',
      'u2',
      'd70',
    ]);
  });

  it('idempotently deduplicates events by id and (sessionId, seq)', () => {
    const events = [
      { id: 'u1', seq: -1700000001000, sessionId: 'ses_1', createdAt: '2026-12-08T10:00:00.000Z' },
      { id: 'd2', seq: 2, sessionId: 'ses_1', createdAt: '2026-12-08T10:02:00.000Z' },
      { id: 'd1', seq: 1, sessionId: 'ses_1', createdAt: '2026-12-08T10:03:00.000Z' },
      { id: 'd1', seq: 1, sessionId: 'ses_1', createdAt: '2026-12-08T10:03:00.000Z' },
      { id: 'd1-copy', seq: 1, sessionId: 'ses_1', createdAt: '2026-12-08T10:03:00.000Z' },
      { id: 'd2', seq: 99, sessionId: 'ses_1', createdAt: '2026-12-08T10:04:00.000Z' },
      { id: 'other2', seq: 2, sessionId: 'ses_2', createdAt: '2026-12-08T10:02:00.000Z' },
    ];
    const sorted = sortEventsChronologically(events);
    expect(sorted.map((e) => e.id)).toEqual(['u1', 'd1', 'other2', 'd2']);
    expect(sortEventsChronologically(sorted)).toEqual(sorted);
  });

  it('repairs sequence order only within each session’s chronological slots', () => {
    const events = [
      { ...stream(12), createdAt: '2026-12-08T10:00:01.000Z' },
      { ...stream(10, 'review'), createdAt: '2026-12-08T10:00:02.000Z' },
      { ...stream(-1, null), createdAt: '2026-12-08T10:00:03.000Z' },
      { ...stream(10), createdAt: '2026-12-08T10:00:04.000Z' },
      { ...stream(4, 'review'), createdAt: '2026-12-08T10:00:05.000Z' },
    ];
    const sorted = sortEventsChronologically(events);
    expect(sorted).toEqual([events[3], events[4], events[2], events[0], events[1]]);
    expect(sortEventsChronologically(sorted)).toEqual(sorted);
  });

  it('keeps input order for exact time and sequence ties even when a tied slot is refilled', () => {
    const firstSlot = stream(12, 'review');
    const secondSlot = stream(12);
    const late = { ...stream(11, 'review'), createdAt: '2026-12-08T10:00:01.000Z' };
    expect(sortEventsChronologically([firstSlot, secondSlot])).toEqual([firstSlot, secondSlot]);
    const sorted = sortEventsChronologically([firstSlot, secondSlot, late]);
    expect(sorted).toEqual([late, secondSlot, firstSlot]);
    expect(sortEventsChronologically(sorted)).toEqual(sorted);
  });

  it('keeps a review error between the main session’s work spans', () => {
    const events: TaskEventItem[] = [
      { ...stream(-1), payload: { role: 'user', text: 'Review the change' } },
      {
        ...stream(10),
        eventType: 'tool_call',
        payload: { tool: 'Bash', input: { command: 'git status' } },
        createdAt: '2026-12-08T10:00:01.000Z',
      },
      {
        ...stream(11, 'review'),
        eventType: 'error',
        payload: { message: 'Review failed' },
        createdAt: '2026-12-08T10:00:02.000Z',
      },
      {
        ...stream(12),
        eventType: 'tool_call',
        payload: { tool: 'Bash', input: { command: 'git diff' } },
        createdAt: '2026-12-08T10:00:03.000Z',
      },
    ];
    const units = groupTimelineRenderUnits(buildTimelineBlocks({ liveEvents: events, harness: 'codex' }));
    expect(units.map((unit) => unit.kind === 'block' ? unit.block.type : unit.kind))
      .toEqual(['message', 'work_span', 'error', 'work_span']);
  });

  it('keeps a streamed reply monotonic by seq across a mid-stream Steer negative event with jittered timestamps', () => {
    const events = [
      { id: 'u1', seq: -1700000001000, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:00.000Z' },
      { id: 'd1', seq: 1, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.001Z' },
      { id: 'd3', seq: 3, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.002Z' },
      { id: 'steer', seq: -1700000001500, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.003Z' },
      { id: 'd2', seq: 2, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.004Z' },
      { id: 'd4', seq: 4, sessionId: 'ses_1', createdAt: '2026-12-08T12:38:01.005Z' },
    ];
    const sorted = sortEventsChronologically(events);
    expect(sorted.map((e) => e.id)).toEqual(['u1', 'd1', 'd2', 'steer', 'd3', 'd4']);
    expect(sorted.filter((e) => e.seq > 0).map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(sortEventsChronologically(sorted).map((e) => e.id)).toEqual([
      'u1',
      'd1',
      'd2',
      'steer',
      'd3',
      'd4',
    ]);
  });

  it('parses :line, :line:col, and #Lline file references while rejecting URLs and non-files', () => {
    expect(parseFileLineRef('src/index.ts:42')).toEqual({ path: 'src/index.ts', line: 42 });
    expect(parseFileLineRef('src/index.ts:42:7')).toEqual({ path: 'src/index.ts', line: 42 });
    expect(parseFileLineRef('./apps/web/src/App.tsx#L120-L135')).toEqual({
      path: 'apps/web/src/App.tsx',
      line: 120,
    });
    expect(parseFileLineRef('README.md')).toEqual({ path: 'README.md' });
    expect(
      parseFileLineRef(
        'E:/githome/jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt',
      ),
    ).toEqual({
      path: 'E:/githome/jx3-brain/var/diagnostics/initialize-diagnosis-20261209-105241.txt',
    });
    expect(
      parseFileLineRef('file:///Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx#L42C3'),
    ).toEqual({
      path: '/Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx',
      line: 42,
    });
    expect(
      parseFileLineRef('/Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx:18:4'),
    ).toEqual({
      path: '/Users/gordon/githome/CC-AGENT/apps/web/src/App.tsx',
      line: 18,
    });
    expect(parseFileLineRef('https://example.com/a.ts:10')).toBeNull();
    expect(parseFileLineRef('mailto:dev@example.com')).toBeNull();
    expect(parseFileLineRef('/api/health')).toBeNull();
    expect(parseFileLineRef('//evil-host/share/report.txt')).toBeNull();
    expect(parseFileLineRef('--flag-not-a-file')).toBeNull();
  });

  it('isolates prompt, chips and attachments per threadKey without cross-thread leakage', async () => {
    const k1 = 'task:test-a';
    const k2 = 'task:test-b';
    clearThreadFullDraft(k1);
    clearThreadFullDraft(k2);

    saveThreadTextAndChips(k1, 'Prompt A', [{ id: 'c1', kind: 'file', label: 'a.ts', value: 'src/a.ts' }]);
    saveThreadAttachmentsImmediate(k1, [
      { id: 'att1', name: 'shot.png', mimeType: 'image/png', size: 12, dataBase64: 'AAAA' },
    ]);

    expect(loadThreadTextAndChips(k1)).toEqual({
      prompt: 'Prompt A',
      chips: [{ id: 'c1', kind: 'file', label: 'a.ts', value: 'src/a.ts' }],
    });
    expect(loadThreadTextAndChips(k2)).toEqual({ prompt: '', chips: [] });

    const atts1 = await loadThreadAttachments(k1);
    const atts2 = await loadThreadAttachments(k2);
    expect(atts1).toHaveLength(1);
    expect(atts1[0]?.name).toBe('shot.png');
    expect(atts2).toHaveLength(0);

    clearThreadFullDraft(k1);
    expect(await loadThreadAttachments(k1)).toHaveLength(0);
  });

  it('cancels stale debounced empty attachment save when immediate real attachment arrives within 400ms', async () => {
    const k = 'task:race-check';
    clearThreadFullDraft(k);

    const loadPromise = loadThreadAttachments(k);
    saveThreadAttachmentsDebounced(k, []);
    saveThreadAttachmentsImmediate(k, [
      { id: 'real1', name: 'real.png', mimeType: 'image/png', size: 24, dataBase64: 'BBBB' },
    ]);
    await loadPromise;

    await new Promise((r) => setTimeout(r, 450));
    const finalAtts = await loadThreadAttachments(k);
    expect(finalAtts).toHaveLength(1);
    expect(finalAtts[0]?.id).toBe('real1');
    clearThreadFullDraft(k);
  });

  it('finds strictly preceding checkpoint for user message rewind-and-edit', () => {
    const cps = [
      {
        id: 'cp0',
        taskId: 't1',
        turnSeq: 0,
        refName: 'refs/cc-agent/checkpoints/t1/0',
        baseCommit: 'a',
        authoredFiles: [],
        additions: 0,
        deletions: 0,
        status: 'ready',
        createdAt: '2026-12-08T10:00:05Z',
      },
      {
        id: 'cp1',
        taskId: 't1',
        turnSeq: 1,
        refName: 'refs/cc-agent/checkpoints/t1/1',
        baseCommit: 'a',
        authoredFiles: ['a.ts'],
        additions: 5,
        deletions: 1,
        status: 'ready',
        createdAt: '2026-12-08T10:01:00Z',
      },
    ];
    // First message at 10:00:00 has no earlier checkpoint
    expect(findPrecedingCheckpoint(cps, '2026-12-08T10:00:00Z')).toBeNull();
    // Second message at 10:01:30 resolves turn 1 checkpoint
    expect(findPrecedingCheckpoint(cps, '2026-12-08T10:01:30Z')?.turnSeq).toBe(1);
  });
});
