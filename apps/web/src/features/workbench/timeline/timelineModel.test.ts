import { describe, expect, it } from 'vitest';
import {
  clearThreadFullDraft,
  loadThreadAttachments,
  loadThreadTextAndChips,
  saveThreadAttachmentsDebounced,
  saveThreadAttachmentsImmediate,
  saveThreadTextAndChips,
} from '../composer/composerDraftStore';
import { findPrecedingCheckpoint } from './MessageActions';
import { parseFileLineRef, sortEventsChronologically } from './timelineModel';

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
