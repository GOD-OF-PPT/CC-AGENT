import { describe, expect, it } from 'vitest';
import {
  buildNaturalToolGroupSentence,
  classifyTimelineError,
  extractInlineDiffLines,
  formatDayAwareTime,
  formatDurationBetween,
} from './timelineFormat';

describe('timelineFormat helpers (P0/P1)', () => {
  it('formats day-aware timestamps for same-day, cross-day, and cross-year', () => {
    const now = new Date('2026-12-08T22:30:00');
    expect(formatDayAwareTime('2026-12-08T21:43:15', now)).toEqual({
      short: '21:43',
      full: '2026-12-08 21:43:15',
    });
    expect(formatDayAwareTime('2026-12-05T16:32:09', now)).toEqual({
      short: '12/05 16:32',
      full: '2026-12-05 16:32:09',
    });
    expect(formatDayAwareTime('2025-11-01T09:05:00', now)).toEqual({
      short: '2025/11/01 09:05',
      full: '2025-11-01 09:05:00',
    });
  });

  it('formats elapsed duration between turn timestamps', () => {
    expect(formatDurationBetween('2026-12-08T10:00:00Z', '2026-12-08T10:00:00.500Z')).toBeNull();
    expect(formatDurationBetween('2026-12-08T10:00:00Z', '2026-12-08T10:00:55Z')).toBe('55s');
    expect(formatDurationBetween('2026-12-08T10:00:00Z', '2026-12-08T10:01:15Z')).toBe('1m 15s');
  });

  it('builds deduplicated natural-language Chinese tool run sentences', () => {
    const single = buildNaturalToolGroupSentence([
      {
        kind: 'tool',
        text: 'Read',
        toolMeta: { toolName: 'Read', category: 'read', summary: 'Read', filePath: 'apps/web/package.json' },
      },
    ]);
    expect(single).toBe('读取 web/package.json');

    const multi = buildNaturalToolGroupSentence([
      {
        kind: 'tool',
        text: 'Read',
        toolMeta: { toolName: 'Read', category: 'read', summary: 'Read a.ts', filePath: 'src/a.ts' },
      },
      {
        kind: 'tool',
        text: 'Read',
        toolMeta: { toolName: 'Read', category: 'read', summary: 'Read a.ts again', filePath: 'src/a.ts' },
      },
      {
        kind: 'tool',
        text: 'Edit',
        toolMeta: { toolName: 'Edit', category: 'edit', summary: 'Edit b.ts', filePath: 'src/b.ts' },
      },
      {
        kind: 'tool',
        text: 'Bash',
        toolMeta: { toolName: 'Bash', category: 'command', summary: 'pnpm test' },
      },
    ]);
    expect(multi).toBe('已读取 1 个文件、修改 1 个文件并执行 1 条命令');

    const live = buildNaturalToolGroupSentence(
      [
        {
          kind: 'tool',
          text: 'Read',
          toolMeta: { toolName: 'Read', category: 'read', summary: 'Read a.ts', filePath: 'src/a.ts' },
        },
        {
          kind: 'tool',
          text: 'Bash',
          toolMeta: { toolName: 'Bash', category: 'command', summary: 'pnpm test' },
        },
      ],
      { live: true },
    );
    expect(live).toBe('正在读取 1 个文件并执行 1 条命令…');

    const waitOnly = buildNaturalToolGroupSentence([
      { kind: 'tool', text: '已等待聊天', toolMeta: { toolName: 'wait_threads', category: 'wait', summary: '已等待聊天' } },
      { kind: 'tool', text: '已等待聊天', toolMeta: { toolName: 'wait_threads', category: 'wait', summary: '已等待聊天' } },
    ]);
    expect(waitOnly).toBe('已等待聊天');

    const waitAndCmd = buildNaturalToolGroupSentence([
      { kind: 'tool', text: '已等待聊天', toolMeta: { toolName: 'wait_threads', category: 'wait', summary: '已等待聊天' } },
      { kind: 'tool', text: 'ls', toolMeta: { toolName: 'exec_command', category: 'command', summary: 'ls' } },
    ]);
    expect(waitAndCmd).toBe('已执行 1 条命令并等待聊天 1 次');
  });

  it('extracts unified diff and JSON edit hunks for inline rendering', () => {
    const unified = extractInlineDiffLines(
      undefined,
      '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n export { a };',
    );
    expect(unified).toEqual([
      { kind: 'hunk', text: '@@ -1,2 +1,2 @@' },
      { kind: 'del', text: '-const a = 1;' },
      { kind: 'add', text: '+const a = 2;' },
      { kind: 'ctx', text: ' export { a };' },
    ]);

    const jsonEdit = extractInlineDiffLines(
      undefined,
      JSON.stringify({ old_string: 'oldLine', new_string: 'newLine' }),
    );
    expect(jsonEdit).toEqual([
      { kind: 'del', text: '- oldLine' },
      { kind: 'add', text: '+ newLine' },
    ]);
  });

  it('classifies rate limit, invalid model, and general CLI errors cleanly', () => {
    expect(classifyTimelineError('HTTP 429 Too Many Requests: rate limit exceeded').kind).toBe('rate_limit');
    expect(
      classifyTimelineError(
        'droid acp initialize: process exited (stderr=Available built-in models: claude-opus-5)',
      ).kind,
    ).toBe('invalid_model');
    const longErr = classifyTimelineError('Line 1 failure\nStack trace line 2\nLine 3');
    expect(longErr.kind).toBe('general');
    expect(longErr.headline).toBe('Line 1 failure');
    expect(longErr.detail).toContain('Stack trace line 2');

    const upstream503 = classifyTimelineError(
      'rpc error for session/prompt: {"code":-32603,"message":"Internal error: Agent error","data":"503 {\\"error\\":{\\"message\\":\\"503 - Tunnel Unavailable\\",\\"type\\":\\"api_error\\"}}"}',
    );
    expect(upstream503.kind).toBe('general');
    expect(upstream503.headline).toContain('503 - Tunnel Unavailable');
    expect(upstream503.detail).toContain('rpc error for session/prompt');

    const deprecated400 = classifyTimelineError(
      'rpc error for session/prompt: {"code":-32603,"message":"Internal error: Agent error","data":"400 {\\"detail\\":\\"DeepSeek V4.1 Flash is deprecated and no longer available. Switch to an available model to continue.\\",\\"status\\":400}"}',
    );
    expect(deprecated400.kind).toBe('invalid_model');
    expect(deprecated400.headline).toContain('已停用或不可用');
    expect(deprecated400.headline).toContain('DeepSeek V4.1 Flash is deprecated');
  });
});
