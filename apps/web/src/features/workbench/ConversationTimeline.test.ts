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

  it('chronologically interleaves approvals, cross-harness switches, context boundaries & turn checkpoints', () => {
    const blocks = buildTimelineBlocks({
      harness: 'claude',
      model: 'opus',
      liveEvents: [
        {
          id: 'u1',
          seq: -100,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '第一轮需求' },
          createdAt: '2026-12-08T06:00:00Z',
        },
        {
          id: 'a1',
          seq: 1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'assistant', text: '第一轮完成' },
          createdAt: '2026-12-08T06:00:10Z',
        },
        {
          id: 'ctx1',
          seq: -200,
          sessionId: 's2',
          eventType: 'status',
          payload: { kind: 'context_boundary', action: 'compact', text: '上下文已压缩为 16k 便携摘要' },
          createdAt: '2026-12-08T06:00:20Z',
        },
        {
          id: 'u2',
          seq: -300,
          sessionId: 's2',
          eventType: 'message',
          payload: { role: 'user', text: '第二轮需求' },
          createdAt: '2026-12-08T06:00:30Z',
        },
      ],
      approvals: [
        {
          id: 'ap_resolved',
          taskId: 't1',
          sessionId: 's1',
          hostId: 'h1',
          harness: 'claude',
          category: 'command',
          title: '运行构建',
          commandText: 'pnpm build',
          filePath: null,
          status: 'allowed',
          decisionNote: null,
          requestedAt: '2026-12-08T06:00:05Z',
          resolvedAt: '2026-12-08T06:00:06Z',
        },
        {
          id: 'ap_pending',
          taskId: 't1',
          sessionId: 's2',
          hostId: 'h1',
          harness: 'claude',
          category: 'command',
          title: '推送分支',
          commandText: 'git push',
          filePath: null,
          status: 'pending',
          decisionNote: null,
          requestedAt: '2026-12-08T06:00:35Z',
          resolvedAt: null,
        },
      ],
      switches: [
        {
          id: 'sw_same',
          fromHarness: 'claude',
          toHarness: 'claude',
          reason: 'compact',
          handoffMarkdown: '',
          createdAt: '2026-12-08T06:00:19Z',
        },
        {
          id: 'sw_cross',
          fromHarness: 'claude',
          toHarness: 'codex',
          reason: '切换执行器',
          handoffMarkdown: '',
          createdAt: '2026-12-08T06:00:25Z',
        },
      ],
      checkpoints: [
        {
          id: 'cp0',
          taskId: 't1',
          turnSeq: 0,
          refName: 'refs/cc-agent/checkpoints/t1/0',
          baseCommit: 'abc',
          authoredFiles: [],
          additions: 0,
          deletions: 0,
          status: 'ready',
          createdAt: '2026-12-08T05:59:59Z',
        },
        {
          id: 'cp1',
          taskId: 't1',
          turnSeq: 1,
          refName: 'refs/cc-agent/checkpoints/t1/1',
          baseCommit: 'abc',
          authoredFiles: ['src/app.ts'],
          additions: 12,
          deletions: 3,
          status: 'ready',
          createdAt: '2026-12-08T06:00:12Z',
        },
      ],
    });

    // Expected order: u1 -> ap_resolved -> a1 -> cp1 -> ctx1 -> sw_cross (sw_same skipped) -> u2 -> ap_pending
    expect(blocks.map((b) => b.id)).toEqual([
      'u1',
      'ap-ap_resolved',
      'a1',
      'cp-cp1',
      'ctx-ctx1',
      'sw-sw_cross',
      'u2',
      'ap-ap_pending',
    ]);

    // Zen hides resolved approval & switch, but ALWAYS preserves pending approval, divider & turn_rollup
    const zen = filterTimelineBlocks(blocks, 'zen');
    expect(zen.map((b) => b.id)).toEqual(['u1', 'a1', 'cp-cp1', 'ctx-ctx1', 'u2', 'ap-ap_pending']);
  });

  it('emits dedicated todo, plan & question blocks and keeps only latest todo per user turn', () => {
    const blocks = buildTimelineBlocks({
      harness: 'claude',
      model: 'opus',
      liveEvents: [
        {
          id: 'u1',
          seq: -1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '规划并实现' },
          createdAt: '2026-12-08T07:00:00Z',
        },
        {
          id: 'td1',
          seq: 1,
          sessionId: 's1',
          eventType: 'tool_call',
          payload: {
            toolName: 'TodoWrite',
            category: 'plan',
            summary: 'TodoWrite (2)',
            callId: 'c-td-1',
            todos: [
              { content: '步骤一', status: 'in_progress' },
              { content: '步骤二', status: 'pending' },
            ],
          },
          createdAt: '2026-12-08T07:00:01Z',
        },
        {
          id: 'td2',
          seq: 2,
          sessionId: 's1',
          eventType: 'tool_call',
          payload: {
            toolName: 'TodoWrite',
            category: 'plan',
            summary: 'TodoWrite (2)',
            callId: 'c-td-2',
            todos: [
              { content: '步骤一', status: 'completed' },
              { content: '步骤二', status: 'in_progress' },
            ],
          },
          createdAt: '2026-12-08T07:00:02Z',
        },
        {
          id: 'pl1',
          seq: 3,
          sessionId: 's1',
          eventType: 'tool_call',
          payload: {
            toolName: 'ExitPlanMode',
            category: 'plan',
            summary: 'ExitPlanMode',
            callId: 'c-plan-1',
            planMarkdown: '# 计划\n1. A',
          },
          createdAt: '2026-12-08T07:00:03Z',
        },
        {
          id: 'q1',
          seq: 4,
          sessionId: 's1',
          eventType: 'tool_call',
          payload: {
            toolName: 'AskUserQuestion',
            category: 'question',
            summary: 'AskUserQuestion',
            callId: 'c-q-1',
            questions: [{ question: '继续？', options: [{ label: '是' }, { label: '否' }] }],
          },
          createdAt: '2026-12-08T07:00:04Z',
        },
      ],
    });

    expect(blocks.map((b) => b.type)).toEqual(['message', 'todo', 'plan', 'question']);
    const todoBlock = blocks.find((b) => b.type === 'todo');
    expect(todoBlock?.type === 'todo' && todoBlock.todos[0]?.status).toBe('completed');
  });

  it('merges imported external tool_call and tool_result sharing the same callId', () => {
    const history: ExternalPreviewMessage[] = [
      { role: 'user', text: '跑一下测试' },
      {
        role: 'tool',
        text: 'pnpm test',
        timestamp: '2026-12-08T08:00:01Z',
        toolMeta: {
          callId: 'call-ext-1',
          toolName: 'Bash',
          category: 'command',
          summary: 'pnpm test',
          command: 'pnpm test',
        },
      },
      {
        role: 'tool',
        text: 'tool_result',
        timestamp: '2026-12-08T08:00:03Z',
        toolMeta: {
          callId: 'call-ext-1',
          toolName: 'tool_result',
          category: 'other',
          summary: 'tool_result',
          outputPreview: 'PASS',
          isError: false,
        },
      },
    ];

    const blocks = buildTimelineBlocks({
      importedHistory: history,
      harness: 'claude',
    });

    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({ type: 'message', role: 'user' });
    expect(blocks[1]).toMatchObject({
      type: 'tool_single',
      item: {
        kind: 'tool',
        toolMeta: {
          callId: 'call-ext-1',
          command: 'pnpm test',
          outputPreview: 'PASS',
        },
      },
    });
  });

  it('tags intermediate assistant prose as commentary (hidden in zen) and final prose as final_answer with turnDuration', () => {
    const blocks = buildTimelineBlocks({
      harness: 'claude',
      model: 'claude-opus-4-6',
      liveEvents: [
        {
          id: 'u1',
          seq: -1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '帮我优化配置' },
          createdAt: '2026-12-08T08:00:00Z',
        },
        {
          id: 'a1',
          seq: 1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'assistant', text: '先读取配置…' },
          createdAt: '2026-12-08T08:00:02Z',
        },
        {
          id: 't1',
          seq: 2,
          sessionId: 's1',
          eventType: 'tool_result',
          payload: { toolName: 'Read', category: 'read', summary: 'read config.json', isError: false },
          createdAt: '2026-12-08T08:00:05Z',
        },
        {
          id: 'a2',
          seq: 3,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'assistant', text: '已完成优化。' },
          createdAt: '2026-12-08T08:00:12Z',
        },
      ],
    });

    const a1 = blocks.find((b) => b.id === 'a1');
    const a2 = blocks.find((b) => b.id === 'a2');
    expect(a1).toMatchObject({ type: 'message', role: 'assistant', phase: 'commentary' });
    expect(a2).toMatchObject({
      type: 'message',
      role: 'assistant',
      phase: 'final_answer',
      turnDuration: '12s',
    });

    const zen = filterTimelineBlocks(blocks, 'zen');
    expect(zen.map((b) => b.id)).toEqual(['u1', 'a2']);
  });

  it('coalesces consecutive reasoning chunks into a standalone reasoning block separate from tool_group', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      model: 'gpt-5.3-codex',
      liveEvents: [
        {
          id: 'u1',
          seq: -1,
          sessionId: 's1',
          eventType: 'message',
          payload: { role: 'user', text: '排查报错' },
          createdAt: '2026-12-08T08:00:00Z',
        },
        {
          id: 'r1',
          seq: 1,
          sessionId: 's1',
          eventType: 'reasoning',
          payload: { text: '**检查日志** ' },
          createdAt: '2026-12-08T08:00:01Z',
        },
        {
          id: 'r2',
          seq: 2,
          sessionId: 's1',
          eventType: 'reasoning',
          payload: { text: '定位构建错误' },
          createdAt: '2026-12-08T08:00:06Z',
        },
        {
          id: 't1',
          seq: 3,
          sessionId: 's1',
          eventType: 'tool_result',
          payload: { toolName: 'Read', category: 'read', summary: 'read a.ts', isError: false },
          createdAt: '2026-12-08T08:00:07Z',
        },
        {
          id: 't2',
          seq: 4,
          sessionId: 's1',
          eventType: 'tool_result',
          payload: { toolName: 'Bash', category: 'command', summary: 'pnpm test', isError: false },
          createdAt: '2026-12-08T08:00:08Z',
        },
      ],
    });

    expect(blocks.map((b) => b.type)).toEqual(['message', 'tool_single', 'tool_group']);
    expect(blocks[1]).toMatchObject({
      type: 'tool_single',
      item: {
        kind: 'reasoning',
        endTimestamp: '2026-12-08T08:00:06Z',
      },
    });
    expect(blocks[2]).toMatchObject({
      type: 'tool_group',
      categoryCounts: { read: 1, command: 1 },
    });
  });

  it('preserves stable block IDs for existing newer messages when older importedHistory messages are prepended', () => {
    const newerPage: ExternalPreviewMessage[] = [
      { id: 'ext:0:10', role: 'user', text: '第 6 轮问题' },
      { id: 'ext:0:11', role: 'assistant', text: '第 6 轮回答' },
    ];
    const olderPage: ExternalPreviewMessage[] = [
      { id: 'ext:0:8', role: 'user', text: '第 5 轮问题' },
      { id: 'ext:0:9', role: 'assistant', text: '第 5 轮回答' },
    ];

    const initialBlocks = buildTimelineBlocks({
      importedHistory: newerPage,
      harness: 'codex',
    });
    const combinedBlocks = buildTimelineBlocks({
      importedHistory: [...olderPage, ...newerPage],
      harness: 'codex',
    });

    expect(initialBlocks.map((b) => b.id)).toEqual(['hist-m-ext:0:10', 'hist-m-ext:0:11']);
    expect(combinedBlocks.map((b) => b.id)).toEqual([
      'hist-m-ext:0:8',
      'hist-m-ext:0:9',
      'hist-m-ext:0:10',
      'hist-m-ext:0:11',
    ]);
  });

  it('attaches Codex update_running_summary phase and phase_fallback headlines onto tool_group without emitting meta steps or splitting stretches', () => {
    const blocks = buildTimelineBlocks({
      harness: 'codex',
      importedHistory: [
        { id: 'm1', role: 'assistant', text: '可以。第 47 项现有工作继续推进。' },
        {
          id: 'p1',
          role: 'tool',
          text: '给出可落地的提速方案',
          toolMeta: {
            toolName: 'update_running_summary',
            category: 'phase',
            summary: '给出可落地的提速方案',
            outputPreview: '给出可落地的提速方案',
          },
        },
        {
          id: 'w1',
          role: 'tool',
          text: '已等待聊天',
          toolMeta: { toolName: 'mcp__codex_app__wait_threads', category: 'wait', summary: '已等待聊天' },
        },
        {
          id: 'pf1',
          role: 'tool',
          text: '中间小标题',
          toolMeta: { toolName: 'reasoning_summary', category: 'phase_fallback', summary: '中间小标题' },
        },
        {
          id: 'c1',
          role: 'tool',
          text: "$p='C:/Users/KSG/.codex/recall-materials/47-clubs'",
          toolMeta: {
            toolName: 'exec_command',
            category: 'command',
            summary: "$p='C:/Users/KSG/.codex/recall-materials/47-clubs'",
            command: "$p='C:/Users/KSG/.codex/recall-materials/47-clubs'",
          },
        },
      ],
    });

    expect(blocks.map((b) => b.type)).toEqual(['message', 'tool_group']);
    const group = blocks[1];
    expect(group).toMatchObject({
      type: 'tool_group',
      phaseTitle: '给出可落地的提速方案',
      phaseCompletedTitle: '给出可落地的提速方案',
      categoryCounts: { wait: 1, command: 1 },
    });
    if (group?.type === 'tool_group') {
      expect(group.items).toHaveLength(2);
      expect(group.items.map((it) => it.toolMeta?.summary)).toEqual([
        '已等待聊天',
        "$p='C:/Users/KSG/.codex/recall-materials/47-clubs'",
      ]);
    }
  });
});
