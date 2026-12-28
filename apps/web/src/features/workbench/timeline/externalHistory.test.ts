import { describe, expect, it } from 'vitest';
import type { ExternalPreviewMessage, ExternalSessionPreviewResponse } from '../../../lib/api';
import { prependExternalHistory, refreshExternalHistory } from './externalHistory';

function response(messages: ExternalPreviewMessage[], nextCursor: string | null = null): ExternalSessionPreviewResponse {
  return {
    item: {
      id: 'local', externalId: 'thread', hostId: 'mac', harness: 'codex', title: '外部历史',
      cwd: '/work', activeWriting: false, updatedAt: '2026-12-28T00:00:00Z', syncedAt: '2026-12-28T00:00:00Z',
    },
    projectId: null, online: true, messages, hasMore: !!nextCursor, nextCursor,
  };
}

function byteRange(rangeStart: number, first: number, end: number): ExternalPreviewMessage[] {
  return Array.from({ length: end - first }, (_, index) => ({
    id: `ext:${rangeStart}:${index}`,
    timestamp: new Date(Date.UTC(2026, 11, 28, 0, 0, first + index)).toISOString(),
    role: 'assistant',
    text: '相同内容',
  }));
}

describe('External history windows', () => {
  it.each([79, 80, 81])('preserves distinct same-text messages across %i new messages and shifted byte windows', count => {
    const initial = refreshExternalHistory(undefined, response(byteRange(0, 0, 80)));
    const refreshed = refreshExternalHistory(initial, response(byteRange(500, count, count + 80), 'before'));
    expect(refreshed.windows).toHaveLength(count === 79 ? 1 : 2);
    const joined = count === 79 ? refreshed : prependExternalHistory(
      refreshed, refreshed.windows[1].key,
      { messages: byteRange(120, count - 3, count), nextCursor: 'older', truncated: false },
    );
    expect(joined.windows).toHaveLength(1);
    expect(joined.preview.messages).toHaveLength(count + 80);
    expect(joined.preview.messages.slice(0, 80).map(m => m.id)).toEqual(initial.preview.messages.map(m => m.id));
    expect(new Set(joined.preview.messages.map(m => m.id)).size).toBe(count + 80);
  });

  it('recognizes stable tool calls even when a byte window changes the rendered ID', () => {
    const call: ExternalPreviewMessage = {
      id: 'ext:0:5', text: '读取', role: 'tool',
      toolMeta: { category: 'read', toolName: 'Read', summary: '读取', callId: 'call-17' },
    };
    const before = refreshExternalHistory(undefined, response([call]));
    const merged = refreshExternalHistory(before, response([{ ...call, id: 'ext:400:1' }]));
    expect(merged.windows).toHaveLength(1);
    expect(merged.preview.messages.map(m => m.id)).toEqual([call.id]);
  });

  it('keeps uncertain repeated messages and assigns distinct window and message keys', () => {
    const text: ExternalPreviewMessage = { text: '继续', role: 'user' };
    const initial = refreshExternalHistory(undefined, response([text, text]));
    const next = refreshExternalHistory(initial, response([text, text], 'before'));
    expect(next.windows).toHaveLength(2);
    expect(new Set(next.windows.map(w => w.key)).size).toBe(2);
    expect(new Set(next.preview.messages.map(m => m.id)).size).toBe(4);
    expect(next.preview.messages).toHaveLength(4);
  });

  it('stops a cursor cycle while keeping the host truncation signal and all loaded messages', () => {
    const initial = refreshExternalHistory(undefined, response(byteRange(0, 3, 6), 'first'));
    const first = prependExternalHistory(initial, initial.windows[0].key, {
      messages: byteRange(0, 1, 3), nextCursor: 'second', truncated: true, cursors: new Set(['first']),
    });
    const last = prependExternalHistory(first, first.windows[0].key, {
      messages: byteRange(0, 0, 1), nextCursor: 'first', truncated: false, cursors: new Set(['first', 'second']),
    });
    expect(last.preview.hasMore).toBe(false);
    expect(last.preview.nextCursor).toBeNull();
    expect(last.preview.historyTruncatedByHost).toBe(true);
    expect(last.preview.messages).toHaveLength(6);
  });

  it('preserves existing history when the fresh response is empty or repeats a previous byte window', () => {
    const current = refreshExternalHistory(undefined, response(byteRange(0, 0, 6)));
    const empty = refreshExternalHistory(current, response([]));
    const replay = refreshExternalHistory(empty, response(byteRange(120, 2, 4)));
    expect(replay.preview.messages.map(m => m.id)).toEqual(current.preview.messages.map(m => m.id));
    expect(replay.windows).toHaveLength(1);
  });

  it('does not join different messages just because the host reused a position', () => {
    const prev = refreshExternalHistory(undefined, response(byteRange(0, 0, 3)));
    const after = refreshExternalHistory(prev, response(byteRange(0, 12, 15)));
    expect(after.windows).toHaveLength(2);
    expect(new Set(after.preview.messages.map(m => m.id)).size).toBe(6);
  });

  it('retains both gaps and cursors when only an early window is replayed while the tail grows', () => {
    const a = refreshExternalHistory(undefined, response(byteRange(0, 0, 5), 'older'));
    const b = refreshExternalHistory(a, response(byteRange(400, 90, 100), 'bridge-a'));
    const c = refreshExternalHistory(b, response(byteRange(800, 200, 210), 'bridge-b'));
    const replay = refreshExternalHistory(c, response(byteRange(8, 1, 4)));
    expect(replay.windows.map(w => w.nextCursor)).toEqual(['older', 'bridge-a', 'bridge-b']);
    expect(replay.windows.map(w => w.messages.length)).toEqual([5, 10, 10]);
    expect(replay.windows[2].key).toBe(c.windows[2].key);
    const bridge = prependExternalHistory(replay, replay.windows[1].key, {
      messages: byteRange(100, 4, 90), nextCursor: null, truncated: false,
    });
    expect(bridge.windows.map(w => w.nextCursor)).toEqual(['older', 'bridge-b']);
    expect(bridge.windows[1].messages).toEqual(c.windows[2].messages);
    const late = refreshExternalHistory(bridge, response(byteRange(200, 92, 100)));
    expect(late.windows.map(w => w.nextCursor)).toEqual(['older', 'bridge-b']);
    expect(late.preview.messages).toHaveLength(110);
  });

  it.each([0, 5])('joins only the covered gaps when the third page starts at m%i', start => {
    const range = (from: number, to: number): ExternalPreviewMessage[] =>
      Array.from({ length: to - from }, (_, index) => ({
        id: 'm' + (from + index), text: '第 ' + (from + index) + ' 条', role: 'assistant',
      }));
    const a = refreshExternalHistory(undefined, response(range(0, 3), 'older'));
    const b = refreshExternalHistory(a, response(range(6, 9), 'first-gap'));
    const c = refreshExternalHistory(b, response(range(12, 15), 'second-gap'));
    const result = prependExternalHistory(c, c.windows[2].key, {
      messages: range(start, 12), nextCursor: start === 0 ? null : 'still-missing', truncated: false,
    });
    const ids = result.preview.messages.map(m => m.id);
    const expected = [...range(0, 3), ...range(Math.max(start, 3), 15)].map(m => m.id);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(ids.length);
    expect(result.windows.map(window => window.nextCursor)).toEqual(start === 0 ? ['older'] : ['older', 'still-missing']);
    expect(result.windows[0].key).toBe(a.windows[0].key);
    expect(result.preview.nextCursor).toBe('older');
    expect(result.preview.messages.find(m => m.id === 'm12')).toEqual(c.preview.messages.at(-3));
  });
});
