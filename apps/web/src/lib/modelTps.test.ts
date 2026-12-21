import { describe, expect, it } from 'vitest';
import {
  buildModelTpsKey,
  createIdleSessionTpsSnapshot,
  estimateTextTokens,
  extractExternalPreviewTurnTps,
  extractHistoricalTurnTps,
  extractUsageOutputTokens,
  formatTpsNumber,
  LiveModelTpsTracker,
  mergeTimeIntervals,
} from './modelTps';

describe('modelTps benchmark-grade session-bound engine', () => {
  it('estimates tokens with BPE-aligned pre-tokenization and model-family CJK weights', () => {
    expect(estimateTextTokens('')).toBe(0);
    // English prose: 9 words + period ≈ 10 BPE tokens (vs naive chars/4 = 11)
    const english = estimateTextTokens('The quick brown fox jumps over the lazy dog.');
    expect(english).toBeGreaterThanOrEqual(9.5);
    expect(english).toBeLessThanOrEqual(11);

    // Code indentation collapses runs (4 spaces ≈ 1 tok) and multi-char operators (`===`, `=>`) count as 1 tok
    const code = estimateTextTokens('    const fn = (a, b) => a === b ? 123 : 456;');
    expect(code).toBeGreaterThanOrEqual(16);
    expect(code).toBeLessThanOrEqual(22);

    // Model-family CJK densities: Claude (0.82) > OpenAI/Codex (0.65) > DeepSeek (0.58)
    const cjkSample = '你好世界人工智能性能基准测试';
    const cjkClaude = estimateTextTokens(cjkSample, 'claude', 'claude-opus-4');
    const cjkCodex = estimateTextTokens(cjkSample, 'codex', 'gpt-5.4');
    const cjkDeepSeek = estimateTextTokens(cjkSample, 'dsh', 'deepseek-chat');
    expect(cjkClaude).toBeGreaterThan(cjkCodex);
    expect(cjkCodex).toBeGreaterThan(cjkDeepSeek);
  });

  it('eliminates chunk-splitting bias inside a live streaming burst via rolling BPE buffer', () => {
    const trackerWhole = new LiveModelTpsTracker();
    const trackerSplit = new LiveModelTpsTracker();

    trackerWhole.beginTurn({ taskId: 'whole', harness: 'codex', model: 'gpt-5.4', nowMs: 1000 });
    trackerSplit.beginTurn({ taskId: 'split', harness: 'codex', model: 'gpt-5.4', nowMs: 1000 });

    const sentence = 'function calculateSpeed(count: number) { return count === 42; }';
    trackerWhole.ingestEvent({
      taskId: 'whole',
      harness: 'codex',
      model: 'gpt-5.4',
      eventType: 'message',
      payload: { role: 'assistant', delta: true, text: sentence },
      seq: 1,
      eventTsMs: 1200,
      nowMs: 1200,
    });

    // Feed the exact same sentence broken into arbitrary 2-char sub-word fragments
    let seq = 1;
    for (let i = 0; i < sentence.length; i += 2) {
      trackerSplit.ingestEvent({
        taskId: 'split',
        harness: 'codex',
        model: 'gpt-5.4',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: sentence.slice(i, i + 2) },
        seq: seq++,
        eventTsMs: 1200 + seq * 20,
        nowMs: 1200 + seq * 20,
      });
    }

    expect(trackerSplit.getActiveTurnSnapshot('split')!.outputTokens).toBe(
      trackerWhole.getActiveTurnSnapshot('whole')!.outputTokens,
    );
  });

  it('merges overlapping pause intervals without double-subtraction', () => {
    expect(mergeTimeIntervals([])).toBe(0);
    expect(
      mergeTimeIntervals([
        [2000, 6000],
        [3000, 7000],
        [9000, 10000],
      ]),
    ).toBe(6000);
  });

  it('formats TPS numbers cleanly across ranges', () => {
    expect(formatTpsNumber(null)).toBe('—');
    expect(formatTpsNumber(0)).toBe('—');
    expect(formatTpsNumber(6.84)).toBe('6.8');
    expect(formatTpsNumber(58.44)).toBe('58.4');
    expect(formatTpsNumber(128.6)).toBe('129');
  });

  it('computes startup-bias-free pure decode TPS (1/TPOT) immune to network burst jitter via host eventTsMs', () => {
    const tracker = new LiveModelTpsTracker();
    tracker.beginTurn({
      taskId: 't1',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      nowMs: 1000,
      eventTsMs: 1000,
    });

    // Chunk 1 arrives at host t=1500 (TTFT = 500ms); must not emit a TPS spike on chunk 1
    tracker.ingestEvent({
      taskId: 't1',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      eventType: 'message',
      payload: { role: 'assistant', delta: true, text: 'hello' },
      seq: 1,
      eventTsMs: 1500,
      nowMs: 1500,
    });
    const afterFirst = tracker.getActiveTurnSnapshot('t1');
    expect(afterFirst?.phase).toBe('streaming');
    expect(afterFirst?.ttftMs).toBe(500);
    expect(afterFirst?.currentTps).toBeNull();

    // Stream 1 BPE token (' word') every 50ms in host time (true rate = 20.0 tok/s),
    // even if overseas VPS/TCP buffers all 20 chunks and delivers them to the browser within 5ms!
    for (let i = 1; i <= 20; i++) {
      tracker.ingestEvent({
        taskId: 't1',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: ' word' },
        seq: 1 + i,
        eventTsMs: 1500 + i * 50,
        nowMs: 3000 + Math.floor(i / 4),
      });
    }

    const snap = tracker.getActiveTurnSnapshot('t1')!;
    expect(snap.phase).toBe('streaming');
    expect(snap.currentTps).not.toBeNull();
    expect(snap.currentTps!).toBeCloseTo(20.0, 1);
    expect(snap.averageTps!).toBeCloseTo(20.0, 1);
    expect(snap.outputTokens).toBe(21);

    // Settling writes authoritative pure Decode TPS (20 / 1.0s = 20.0) into currentTps
    tracker.settleTurn('t1', 3010, 2500);
    const settled = tracker.getActiveTurnSnapshot('t1')!;
    expect(settled.phase).toBe('idle');
    expect(settled.currentTps!).toBeCloseTo(20.0, 1);
    expect(settled.averageTps!).toBeCloseTo(20.0, 1);
    expect(settled.activeDecodeMs).toBe(1000);
  });

  it('isolates parallel tool pauses and auto-closes Claude unclosed tool_call pauses on next assistant output', () => {
    const tracker = new LiveModelTpsTracker();
    tracker.beginTurn({
      taskId: 't_tool',
      harness: 'claude',
      model: 'opus',
      nowMs: 10_000,
      eventTsMs: 10_000,
    });

    // Burst 1: 3 BPE tokens (' alpha beta gamma') every 50ms -> 60.0 tok/s over 1000ms
    for (let i = 0; i <= 20; i++) {
      tracker.ingestEvent({
        taskId: 't_tool',
        harness: 'claude',
        model: 'opus',
        eventType: 'reasoning',
        payload: { delta: true, text: i === 0 ? 'alpha beta gamma' : ' alpha beta gamma' },
        seq: 100 + i,
        eventTsMs: 10_500 + i * 50,
        nowMs: 10_500 + i * 50,
      });
    }
    const beforeTool = tracker.getActiveTurnSnapshot('t_tool')!;
    expect(beforeTool.currentTps!).toBeCloseTo(60.0, 0);

    // Parallel tools: c1 [11550..31550], c2 [12550..32550] (no tool_result for c2, simulating Claude)
    tracker.ingestEvent({
      taskId: 't_tool',
      harness: 'claude',
      model: 'opus',
      eventType: 'tool_call',
      payload: { callId: 'c1', toolName: 'Bash' },
      seq: 130,
      eventTsMs: 11_550,
      nowMs: 11_550,
    });
    tracker.ingestEvent({
      taskId: 't_tool',
      harness: 'claude',
      model: 'opus',
      eventType: 'tool_call',
      payload: { callId: 'c2', toolName: 'Read' },
      seq: 131,
      eventTsMs: 12_550,
      nowMs: 12_550,
    });
    tracker.tick('t_tool', 25_000);
    const duringTool = tracker.getActiveTurnSnapshot('t_tool')!;
    expect(duringTool.phase).toBe('tool');
    expect(duringTool.currentTps!).toBeCloseTo(60.0, 0);

    tracker.ingestEvent({
      taskId: 't_tool',
      harness: 'claude',
      model: 'opus',
      eventType: 'tool_result',
      payload: { callId: 'c1', toolName: 'Bash' },
      seq: 132,
      eventTsMs: 31_550,
      nowMs: 31_550,
    });

    // Burst 2 resumes at 32_000 (auto-closing c2 at 32_000 so union pause = [11550, 32000] = 20450ms)
    for (let i = 0; i <= 20; i++) {
      tracker.ingestEvent({
        taskId: 't_tool',
        harness: 'claude',
        model: 'opus',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: i === 0 ? 'alpha beta gamma' : ' alpha beta gamma' },
        seq: 140 + i,
        eventTsMs: 32_000 + i * 50,
        nowMs: 32_000 + i * 50,
      });
    }
    tracker.settleTurn('t_tool', 33_050, 33_000);

    const settled = tracker.getActiveTurnSnapshot('t_tool')!;
    expect(settled.phase).toBe('idle');
    expect(settled.activeDecodeMs).toBe(2000);
    expect(settled.averageTps!).toBeCloseTo(60.0, 0);
    expect(settled.currentTps!).toBeCloseTo(60.0, 0);
    // Effective TPS excludes merged tool pause (~20.45s), so net model time ≈ 2.55s -> ~49 tok/s (not ~5 tok/s!)
    expect(settled.effectiveTps!).toBeGreaterThan(40);
  });

  it('calibrates realistic usage tokens while guarding pure Decode TPS against hidden-CoT/tool-JSON inflation', () => {
    expect(
      extractUsageOutputTokens({ update: { sessionUpdate: 'usage_update', used: 32000, size: 131072 } }),
    ).toBeNull();
    expect(extractUsageOutputTokens({ input_tokens: 1200, output_tokens: 450 })).toEqual({
      turnOutputTokens: 450,
    });
    expect(
      extractUsageOutputTokens({
        tokenUsage: {
          last: { outputTokens: 120 },
          total: { outputTokens: 340 },
        },
      }),
    ).toEqual({
      lastCallOutputTokens: 120,
      threadTotalOutputTokens: 340,
    });

    // Case A: Normal BPE calibration (streamed ~66 BPE tokens over 1.0s, usage reports exact 80 tokens -> ratio 1.21)
    const tracker = new LiveModelTpsTracker();
    tracker.beginTurn({ taskId: 't_u', harness: 'codex', model: 'gpt-6.2-sol', nowMs: 1000, eventTsMs: 1000 });
    for (let i = 0; i <= 10; i++) {
      tracker.ingestEvent({
        taskId: 't_u',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: ' one two three four five six' },
        seq: i + 1,
        eventTsMs: 1200 + i * 100,
        nowMs: 1200 + i * 100,
      });
    }
    tracker.ingestEvent({
      taskId: 't_u',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      eventType: 'usage',
      payload: {
        tokenUsage: {
          last: { outputTokens: 80 },
          total: { outputTokens: 80 },
        },
      },
      seq: 20,
      eventTsMs: 2250,
      nowMs: 2250,
    });
    tracker.settleTurn('t_u', 2260, 2260);
    const snap = tracker.getActiveTurnSnapshot('t_u')!;
    expect(snap.exactTokens).toBe(true);
    expect(snap.outputTokens).toBe(80);
    // 60 decode tokens / 1.0s * (80/66) ≈ 72.7 tok/s; settled currentTps equals authoritative averageTps
    expect(snap.averageTps!).toBeCloseTo(72.7, 0);
    expect(snap.currentTps!).toBeCloseTo(snap.averageTps!, 5);

    // Case B: Hidden reasoning / unstreamed tokens inflation guard
    // Only 21 streamed tokens over 1.0s (~20 tok/s), but usage reports 1200 tokens (including hidden CoT)
    tracker.beginTurn({ taskId: 't_cot', harness: 'codex', model: 'o3', nowMs: 5000, eventTsMs: 5000 });
    for (let i = 0; i <= 20; i++) {
      tracker.ingestEvent({
        taskId: 't_cot',
        harness: 'codex',
        model: 'o3',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: i === 0 ? 'answer' : ' word' },
        seq: i + 1,
        eventTsMs: 15_000 + i * 50,
        nowMs: 15_000 + i * 50,
      });
    }
    tracker.ingestEvent({
      taskId: 't_cot',
      harness: 'codex',
      model: 'o3',
      eventType: 'usage',
      payload: { input_tokens: 500, output_tokens: 1200 },
      seq: 30,
      eventTsMs: 16_050,
      nowMs: 16_050,
    });
    tracker.settleTurn('t_cot', 16_060, 16_060);
    const cotSnap = tracker.getActiveTurnSnapshot('t_cot')!;
    expect(cotSnap.exactTokens).toBe(true);
    expect(cotSnap.outputTokens).toBe(1200);
    // Pure Decode TPS stays realistic (~20 tok/s) instead of exploding to 1200 tok/s!
    expect(cotSnap.averageTps!).toBeCloseTo(20.0, 1);
    // Effective E2E TPS accounts for all 1200 tokens over 11.0s total inference time ≈ 109 tok/s
    expect(cotSnap.effectiveTps!).toBeCloseTo(109.1, 0);

    // Case C: Non-streaming single-chunk turn falls back to authoritative E2E TPS
    tracker.beginTurn({ taskId: 't_u', harness: 'codex', model: 'gpt-6.2-sol', nowMs: 25_000, eventTsMs: 25_000 });
    tracker.ingestEvent({
      taskId: 't_u',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      eventType: 'message',
      payload: { role: 'assistant', text: 'Full response without deltas' },
      seq: 21,
      eventTsMs: 27_000,
      nowMs: 27_000,
    });
    tracker.ingestEvent({
      taskId: 't_u',
      harness: 'codex',
      model: 'gpt-6.2-sol',
      eventType: 'usage',
      payload: {
        tokenUsage: {
          last: { outputTokens: 120 },
          total: { outputTokens: 200 },
        },
      },
      seq: 22,
      eventTsMs: 27_050,
      nowMs: 27_050,
    });
    tracker.settleTurn('t_u', 27_060, 27_060);
    const snap2 = tracker.getActiveTurnSnapshot('t_u')!;
    expect(snap2.exactTokens).toBe(true);
    expect(snap2.outputTokens).toBe(120);
    expect(snap2.currentTps!).toBeCloseTo(60.0, 0);
  });

  it('binds TPS strictly per session so two sessions sharing the same model never leak TPS', () => {
    const tracker = new LiveModelTpsTracker();
    tracker.beginTurn({ taskId: 'task_a', harness: 'claude', model: 'opus', nowMs: 1000, eventTsMs: 1000 });
    for (let i = 0; i <= 10; i++) {
      tracker.ingestEvent({
        taskId: 'task_a',
        harness: 'claude',
        model: 'opus',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: ' hello world' },
        seq: i + 1,
        eventTsMs: 1200 + i * 50,
        nowMs: 1200 + i * 50,
      });
    }
    tracker.settleTurn('task_a', 1800, 1800);

    const snapA = tracker.resolveSessionSnapshot({
      taskId: 'task_a',
      isRunning: false,
      harness: 'claude',
      model: 'opus',
    });
    expect(snapA.taskId).toBe('task_a');
    expect(snapA.currentTps!).toBeCloseTo(40.0, 0);

    // Session B using the EXACT same claude / opus model must stay idle with currentTps: null (no cross-session leakage!)
    const snapB = tracker.resolveSessionSnapshot({
      taskId: 'task_b',
      isRunning: false,
      harness: 'claude',
      model: 'opus',
    });
    expect(snapB.taskId).toBe('task_b');
    expect(snapB.phase).toBe('idle');
    expect(snapB.currentTps).toBeNull();
    expect(snapB.effectiveTps).toBeNull();
    expect(snapB.outputTokens).toBe(0);
    expect(createIdleSessionTpsSnapshot({ taskId: 'task_b', harness: 'claude', model: 'opus' }).modelKey).toBe(
      buildModelTpsKey('claude', 'opus'),
    );
  });

  it('preserves early WS stream events arriving before task metadata syncs via syncTaskMeta', () => {
    const tracker = new LiveModelTpsTracker();

    tracker.ingestEvent({
      taskId: 'task_new',
      eventType: 'message',
      payload: { role: 'user', text: 'hello' },
      seq: -1,
      eventTsMs: 2000,
      nowMs: 2000,
    });
    for (let i = 0; i <= 10; i++) {
      tracker.ingestEvent({
        taskId: 'task_new',
        eventType: 'message',
        payload: { role: 'assistant', delta: true, text: ' hello world' },
        seq: i + 1,
        eventTsMs: 2400 + i * 50,
        nowMs: 2400 + i * 50,
      });
    }

    const synced = tracker.syncTaskMeta({
      taskId: 'task_new',
      harness: 'antigravity',
      model: 'gemini-4-carbon',
      channelId: null,
    });
    expect(synced).toBe(true);

    const all = tracker.getAllSessionSnapshots();
    const snap = all['task_new']!;
    expect(snap.harness).toBe('antigravity');
    expect(snap.model).toBe('gemini-4-carbon');
    expect(snap.ttftMs).toBe(400);
    expect(snap.currentTps!).toBeCloseTo(40.0, 0);
  });

  it('reconstructs TTFT-free historical Decode TPS from coalesced streamStartedAt metadata, fallback history, and external previews', () => {
    // 1. Coalesced streaming turn with 6.0s TTFT + 2.0s pure decode of 101 words -> Decode TPS = 50.0, E2E TPS = 12.6
    const words101 = Array.from({ length: 101 }, (_, i) => `word${i}`).join(' ');
    const coalescedHist = extractHistoricalTurnTps(
      [
        {
          id: 'u1',
          seq: -1,
          sessionId: 's_stream',
          eventType: 'message',
          payload: { role: 'user', text: 'Write an explanation' },
          createdAt: '2026-12-21T10:00:00.000Z',
        },
        {
          id: 'a1',
          seq: 101,
          sessionId: 's_stream',
          eventType: 'message',
          payload: {
            role: 'assistant',
            delta: true,
            text: words101,
            streamStartedAt: '2026-12-21T10:00:06.000Z',
            streamFirstTextLen: 'word0'.length,
            streamChunkCount: 101,
          },
          createdAt: '2026-12-21T10:00:08.000Z',
        },
        {
          id: 'u2',
          seq: 102,
          sessionId: 's_stream',
          eventType: 'usage',
          payload: { input_tokens: 400, output_tokens: 101 },
          createdAt: '2026-12-21T10:00:08.100Z',
        },
      ],
      'claude',
      'opus',
      null,
      'task_coalesced',
    );
    expect(coalescedHist).not.toBeNull();
    expect(coalescedHist!.ttftMs).toBe(6000);
    expect(coalescedHist!.activeDecodeMs).toBe(2000);
    // Pure Decode TPS excludes the 6.0s TTFT -> ~50 tok/s (not dragged down to 12.6 tok/s!)
    expect(coalescedHist!.currentTps!).toBeGreaterThan(45);
    expect(coalescedHist!.currentTps!).toBeLessThan(55);
    // Effective E2E TPS includes the 6.0s TTFT -> 101 / 8.0s = 12.6 tok/s
    expect(coalescedHist!.effectiveTps!).toBeCloseTo(12.6, 0);

    // 2. Legacy historical turn without streamStartedAt falls back to pause-subtracted effective TPS
    const hist = extractHistoricalTurnTps(
      [
        {
          id: 'e1',
          seq: -1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: 'Run tests and explain' },
          createdAt: '2026-12-21T10:00:00.000Z',
        },
        {
          id: 'e2',
          seq: 1,
          sessionId: 's1',
          eventType: 'tool_call',
          payload: { callId: 'bash1', toolName: 'Bash' },
          createdAt: '2026-12-21T10:00:01.000Z',
        },
        {
          id: 'e3',
          seq: 2,
          sessionId: 's1',
          eventType: 'tool_result',
          payload: { callId: 'bash1', toolName: 'Bash' },
          createdAt: '2026-12-21T10:00:11.000Z',
        },
        {
          id: 'e4',
          seq: 3,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'assistant', text: 'All tests passed.' },
          createdAt: '2026-12-21T10:00:13.000Z',
        },
        {
          id: 'e5',
          seq: 4,
          sessionId: 's1',
          eventType: 'usage',
          payload: { input_tokens: 500, output_tokens: 150 },
          createdAt: '2026-12-21T10:00:13.100Z',
        },
      ],
      'claude',
      'opus',
      null,
      'task_hist',
    );
    expect(hist).not.toBeNull();
    expect(hist!.taskId).toBe('task_hist');
    expect(hist!.isHistorical).toBe(true);
    expect(hist!.exactTokens).toBe(true);
    expect(hist!.outputTokens).toBe(150);
    expect(hist!.activeDecodeMs).toBe(3000);
    expect(hist!.currentTps!).toBeCloseTo(50.0, 1);

    // 3. Paginated tail without role='user' still falls back to events[0] baseline timestamp
    const paginated = extractHistoricalTurnTps(
      [
        {
          id: 'p1',
          seq: 10,
          sessionId: 's2',
          eventType: 'reasoning',
          payload: { text: 'Thinking step...' },
          createdAt: '2026-12-21T11:00:00.000Z',
        },
        {
          id: 'p2',
          seq: 11,
          sessionId: 's2',
          eventType: 'message',
          payload: { role: 'assistant', text: 'alpha '.repeat(100).trim() },
          createdAt: '2026-12-21T11:00:02.000Z',
        },
      ],
      'codex',
      'gpt-6.2-sol',
      null,
      'task_page',
    );
    expect(paginated).not.toBeNull();
    expect(paginated!.currentTps!).toBeGreaterThan(45);

    // 4. External preview message list
    const extSnap = extractExternalPreviewTurnTps(
      [
        { role: 'user', text: 'Summarize repo', timestamp: '2026-12-21T12:00:00.000Z' },
        { role: 'assistant', text: 'token '.repeat(60).trim(), timestamp: '2026-12-21T12:00:02.000Z' },
      ],
      'codex',
      'gpt-6.2-sol',
      'ext:e1',
    );
    expect(extSnap).not.toBeNull();
    expect(extSnap!.taskId).toBe('ext:e1');
    expect(extSnap!.currentTps!).toBeCloseTo(30.0, 0);
  });
});
