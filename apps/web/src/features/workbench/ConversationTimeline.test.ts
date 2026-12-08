import { describe, expect, it } from 'vitest';
import type { ExternalPreviewMessage } from '../../lib/api';
import {
  buildTimelineBlocks,
  filterTimelineBlocks,
} from './ConversationTimeline';

describe('ConversationTimeline semantic tool grouping & 4-tier Zen filtering', () => {
  it('coalesces 5 consecutive exec tool calls into a single SemanticToolGroup and unwraps <codex_delegation>', () => {
    const history: ExternalPreviewMessage[] = [
      {
        role: 'tool',
        text: '<codex_delegation>',
        toolMeta: {
          toolName: 'tool_result',
          category: 'other',
          summary: '<codex_delegation>',
          outputPreview:
            '<codex_delegation>\n  <source_thread_id>01a253e4-f9b1</source_thread_id>\n  <input>请核验第 40 项工作树状态</input>\n</codex_delegation>',
        },
      },
      { role: 'assistant', text: '我先核对当前工作树。' },
      { role: 'tool', text: 'exec', toolMeta: { toolName: 'exec', category: 'command', summary: 'git status' } },
      { role: 'tool', text: 'exec', toolMeta: { toolName: 'exec', category: 'command', summary: 'git rev-parse HEAD' } },
      { role: 'tool', text: 'exec', toolMeta: { toolName: 'exec', category: 'read', summary: 'read package.json' } },
      { role: 'tool', text: 'exec', toolMeta: { toolName: 'exec', category: 'command', summary: 'pnpm test', isError: true } },
      { role: 'tool', text: 'exec', toolMeta: { toolName: 'exec', category: 'command', summary: 'git diff' } },
      { role: 'assistant', text: '核验完成。' },
    ];

    const blocks = buildTimelineBlocks({
      importedHistory: history,
      harness: 'codex',
    });

    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toMatchObject({ type: 'message', role: 'user', isDelegated: true });
    if (blocks[0].type === 'message') {
      expect(blocks[0].text).toContain('请核验第 40 项工作树状态');
    }
    expect(blocks[1]).toMatchObject({ type: 'message', role: 'assistant' });
    expect(blocks[2]).toMatchObject({
      type: 'tool_group',
      hasError: true,
      errorCount: 1,
      categoryCounts: { command: 4, read: 1 },
    });
    expect(blocks[3]).toMatchObject({ type: 'message', role: 'assistant' });
  });

  it('preserves failed tools and critical error banners across hideSuccessful, hideAll and zen modes', () => {
    const blocks = buildTimelineBlocks({
      harness: 'claude',
      model: 'opus',
      liveEvents: [
        {
          id: 'e1',
          seq: -1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '跑测试' },
          createdAt: '2026-12-08T05:00:00Z',
        },
        {
          id: 'e2',
          seq: 1,
          sessionId: 's1',
          eventType: 'tool_result',
          payload: { toolName: 'Bash', category: 'command', summary: 'pnpm lint', isError: false },
          createdAt: '2026-12-08T05:00:01Z',
        },
        {
          id: 'e3',
          seq: 2,
          sessionId: 's1',
          eventType: 'tool_result',
          payload: {
            toolName: 'Bash',
            category: 'command',
            summary: 'pnpm test',
            isError: true,
            outputOmitted: true,
            outputByteSize: 8192,
            detailEventSeq: 2,
          },
          createdAt: '2026-12-08T05:00:02Z',
        },
        {
          id: 'e4',
          seq: 3,
          sessionId: 's1',
          eventType: 'error',
          payload: { message: 'Unit tests failed with exit code 1' },
          createdAt: '2026-12-08T05:00:03Z',
        },
      ],
    });

    const hideOk = filterTimelineBlocks(blocks, 'hideSuccessful');
    expect(hideOk.some((b) => b.type === 'tool_single' && b.item.isError)).toBe(true);
    expect(hideOk.some((b) => b.type === 'error')).toBe(true);

    const hideAll = filterTimelineBlocks(blocks, 'hideAll');
    expect(hideAll.some((b) => b.type === 'error')).toBe(true);
    expect(hideAll.some((b) => b.type === 'tool_single' && b.item.isError)).toBe(true);

    const zen = filterTimelineBlocks(blocks, 'zen');
    expect(zen.some((b) => b.type === 'message' && b.role === 'user')).toBe(true);
    expect(zen.some((b) => b.type === 'error')).toBe(true);
  });
});
