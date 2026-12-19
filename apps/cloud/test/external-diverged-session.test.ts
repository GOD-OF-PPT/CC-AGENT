import { describe, expect, it } from 'vitest';
import {
  isAntigravityBrainTranscriptPath,
  isDivergedExternalDesktopSession,
  mergeCachedExternalTailMessages,
  type ExternalPreviewMessage,
} from '../src/external/routes.js';

describe('Antigravity diverged desktop session detection', () => {
  const DESKTOP_TRANSCRIPT_PATH =
    '/Users/gordon/.gemini/antigravity/brain/c7cac69b-51b0-40c6-b9a4-0bb9431de0b8/.system_generated/logs/transcript.jsonl';

  it('recognizes Antigravity Desktop brain transcript paths on POSIX and Windows, excluding CLI sqlite .db files', () => {
    expect(isAntigravityBrainTranscriptPath(DESKTOP_TRANSCRIPT_PATH)).toBe(true);
    expect(
      isAntigravityBrainTranscriptPath(
        'C:\\Users\\gordon\\.gemini\\antigravity\\brain\\abc-123\\.system_generated\\logs\\transcript_full.jsonl',
      ),
    ).toBe(true);
    expect(
      isAntigravityBrainTranscriptPath('/Users/gordon/.antigravity/sessions/2ea5e04c-6010-442d-9927-01f1ddee4595.db'),
    ).toBe(false);
    expect(isAntigravityBrainTranscriptPath('/Users/gordon/.codex/sessions/rollout.jsonl')).toBe(false);
    expect(isAntigravityBrainTranscriptPath(null)).toBe(false);
  });

  it('flags a Desktop transcript as diverged when the managed task forked to a CLI thread and Desktop kept growing', () => {
    expect(
      isDivergedExternalDesktopSession({
        harness: 'antigravity',
        externalId: 'c7cac69b-51b0-40c6-b9a4-0bb9431de0b8',
        filePath: DESKTOP_TRANSCRIPT_PATH,
        activeWriting: false,
        updatedAtExt: '2026-12-19T15:16:35Z',
        lastFileSize: 2_472_872,
        taskSourceRefJson: {
          importedEndOffset: 1_508_249,
          importedCutoffTimestamp: '2026-12-19T00:17:36.064Z',
        },
        taskCreatedAt: '2026-12-19T00:17:36.064Z',
        taskSessionExternalThreadIds: ['2ea5e04c-6010-442d-9927-01f1ddee4595'],
      }),
    ).toBe(true);
  });

  it('flags an actively writing Desktop transcript as diverged when task sessions run on another thread', () => {
    expect(
      isDivergedExternalDesktopSession({
        harness: 'antigravity',
        externalId: 'c7cac69b-51b0-40c6-b9a4-0bb9431de0b8',
        filePath: DESKTOP_TRANSCRIPT_PATH,
        activeWriting: true,
        updatedAtExt: '2026-12-19T00:17:40Z',
        lastFileSize: 1_508_300,
        taskSourceRefJson: {
          importedEndOffset: 1_508_249,
          importedCutoffTimestamp: '2026-12-19T00:17:36.064Z',
        },
        taskCreatedAt: '2026-12-19T00:17:36.064Z',
        taskSessionExternalThreadIds: ['2ea5e04c-6010-442d-9927-01f1ddee4595'],
      }),
    ).toBe(true);
  });

  it('does NOT flag a non-diverged Desktop session that stopped before takeover', () => {
    expect(
      isDivergedExternalDesktopSession({
        harness: 'antigravity',
        externalId: '151aac0f-0000-4000-8000-000000000001',
        filePath:
          '/Users/gordon/.gemini/antigravity/brain/151aac0f-0000-4000-8000-000000000001/.system_generated/logs/transcript.jsonl',
        activeWriting: false,
        updatedAtExt: '2026-12-18T14:00:00Z',
        lastFileSize: 420_000,
        taskSourceRefJson: {
          importedEndOffset: 420_000,
          importedCutoffTimestamp: '2026-12-19T00:17:36.064Z',
        },
        taskCreatedAt: '2026-12-19T00:17:36.064Z',
        taskSessionExternalThreadIds: ['cli-fork-thread-999'],
      }),
    ).toBe(false);
  });

  it('does NOT flag a CLI sqlite shadow session (.db) or a directly resumed same-thread session', () => {
    expect(
      isDivergedExternalDesktopSession({
        harness: 'antigravity',
        externalId: '2ea5e04c-6010-442d-9927-01f1ddee4595',
        filePath: '/Users/gordon/.antigravity/sessions/2ea5e04c-6010-442d-9927-01f1ddee4595.db',
        activeWriting: true,
        updatedAtExt: '2026-12-19T16:00:00Z',
        lastFileSize: 9_999_999,
        taskSourceRefJson: {
          importedEndOffset: 100,
          importedCutoffTimestamp: '2026-12-19T00:17:36.064Z',
        },
        taskCreatedAt: '2026-12-19T00:17:36.064Z',
        taskSessionExternalThreadIds: ['2ea5e04c-6010-442d-9927-01f1ddee4595'],
      }),
    ).toBe(false);

    expect(
      isDivergedExternalDesktopSession({
        harness: 'antigravity',
        externalId: 'c7cac69b-51b0-40c6-b9a4-0bb9431de0b8',
        filePath: DESKTOP_TRANSCRIPT_PATH,
        activeWriting: true,
        updatedAtExt: '2026-12-19T16:00:00Z',
        lastFileSize: 9_999_999,
        taskSourceRefJson: {
          importedEndOffset: 100,
          importedCutoffTimestamp: '2026-12-19T00:17:36.064Z',
        },
        taskCreatedAt: '2026-12-19T00:17:36.064Z',
        taskSessionExternalThreadIds: ['c7cac69b-51b0-40c6-b9a4-0bb9431de0b8'],
      }),
    ).toBe(false);
  });

  it('never flags non-antigravity harnesses such as codex or claude', () => {
    expect(
      isDivergedExternalDesktopSession({
        harness: 'codex',
        externalId: 'c7cac69b-51b0-40c6-b9a4-0bb9431de0b8',
        filePath: DESKTOP_TRANSCRIPT_PATH,
        activeWriting: true,
        updatedAtExt: '2026-12-19T16:00:00Z',
        lastFileSize: 9_999_999,
        taskSourceRefJson: { importedEndOffset: 100 },
        taskCreatedAt: '2026-12-19T00:17:36.064Z',
        taskSessionExternalThreadIds: ['other-thread'],
      }),
    ).toBe(false);
  });
});

describe('mergeCachedExternalTailMessages', () => {
  it('merges newer tail messages onto older cached messages, deduplicates overlap, avoids ID collisions, and enforces cap', () => {
    const existing = [
      { id: 'ext:0', role: 'user', text: 'Dec 11 prompt', timestamp: '2026-12-11T02:10:00Z' },
      { id: 'ext:1', role: 'assistant', text: 'Dec 11 reply', timestamp: '2026-12-11T02:11:52Z' },
      { id: 'ext:2', role: 'user', text: 'Dec 19 overlap', timestamp: '2026-12-19T15:00:00Z' },
    ];
    const incoming: ExternalPreviewMessage[] = [
      // Slice-local IDs restart at ext:0 just like parseExternalTranscript on a 98KB tail probe
      { id: 'ext:0', role: 'user', text: 'Dec 19 overlap', timestamp: '2026-12-19T15:00:00Z' },
      { id: 'ext:1', role: 'assistant', text: 'Dec 19 latest reply', timestamp: '2026-12-19T15:16:35Z' },
    ];

    const merged = mergeCachedExternalTailMessages(existing, incoming, 60);
    expect(merged.map((m) => m.text)).toEqual([
      'Dec 11 prompt',
      'Dec 11 reply',
      'Dec 19 overlap',
      'Dec 19 latest reply',
    ]);
    // Every merged item must have a distinct ID (no React key collisions from slice-local ext:0/ext:1)
    expect(new Set(merged.map((m) => m.id)).size).toBe(merged.length);
  });

  it('truncates cleanly to cap when incoming tail already fills the window', () => {
    const existing = [{ id: 'ext:0', role: 'user', text: 'ancient', timestamp: '2026-12-11T00:00:00Z' }];
    const incoming: ExternalPreviewMessage[] = Array.from({ length: 5 }, (_, i) => ({
      id: `ext:${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      text: `msg-${i}`,
      timestamp: `2026-12-19T15:0${i}:00Z`,
    }));

    const merged = mergeCachedExternalTailMessages(existing, incoming, 3);
    expect(merged.map((m) => m.text)).toEqual(['msg-2', 'msg-3', 'msg-4']);
  });
});
