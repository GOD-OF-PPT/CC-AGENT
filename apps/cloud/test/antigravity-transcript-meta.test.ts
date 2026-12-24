import { describe, expect, it } from 'vitest';
import { parseExternalTranscript, TRANSCRIPT_PARSER_VERSION } from '../src/external/transcript.js';

describe('Antigravity transcript.jsonl meta-tool normalization & diff extraction', () => {
  it('unwraps JSON-encoded args, maps update_focus/update_steps/schedule/exit_plan_mode, and extracts edit diff stats', () => {
    expect(TRANSCRIPT_PARSER_VERSION).toBeGreaterThanOrEqual(9);

    const lines = [
      JSON.stringify({
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-24T07:20:00Z',
        content: '<USER_REQUEST>\n检查并修复部署脚本与测试\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-24T07:20:25Z',
        thinking: 'Verification suites passing completely across protocols and backend.',
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: '"正在运行全量协议与测试校验"' },
          },
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { title: '修复代码', status: 'done' },
                { title: '运行测试', status: 'done' },
                { title: '发布生产 VPS', status: 'in_progress' },
              ]),
            },
          },
          {
            name: 'edit_file',
            args: {
              Path: '"/Users/gordon/githome/CC-AGENT/apps/cloud/src/hosts/hub.ts"',
              Target: '"old line"',
              Replacement: '"new line 1\\nnew line 2"',
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: '"bash scripts/deploy-prebuilt.sh"',
              toolSummary: '"Deploy prebuilt to VPS"',
            },
          },
        ],
        content: '全量本地验证已全部通过，正在通过 `./scripts/deploy-prebuilt.sh` 发布至生产 VPS。',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-24T07:20:26Z',
        content: 'OK',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-24T07:20:27Z',
        content: 'OK',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-24T07:20:28Z',
        content: 'Made 1 replacement in /Users/gordon/githome/CC-AGENT/apps/cloud/src/hosts/hub.ts starting at line 10 (+12/-3 lines).',
      }),
      JSON.stringify({
        step_index: 6,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-24T07:23:04Z',
        content: 'Created At: 2026-12-24T07:20:25Z\nCompleted At: 2026-12-24T07:23:04Z\n==> Deploy complete!',
      }),
      JSON.stringify({
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-24T07:23:10Z',
        thinking: 'Deployment succeeded. Scheduling 25s health check.',
        tool_calls: [
          {
            name: 'schedule',
            args: { DurationSeconds: '25', Prompt: '"Check health"' },
          },
        ],
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('antigravity', lines);
    const tools = parsed.messages.filter((m) => m.role === 'tool');

    const focusTool = tools.find((m) => m.toolMeta?.toolName === 'update_focus');
    expect(focusTool?.toolMeta).toMatchObject({
      category: 'phase',
      summary: '正在运行全量协议与测试校验',
    });

    const stepsTool = tools.find((m) => m.toolMeta?.toolName === 'update_steps');
    expect(stepsTool?.toolMeta?.todos).toEqual([
      { content: '修复代码', status: 'completed' },
      { content: '运行测试', status: 'completed' },
      { content: '发布生产 VPS', status: 'in_progress' },
    ]);

    const editTool = tools.find((m) => m.toolMeta?.toolName === 'edit_file');
    expect(editTool?.toolMeta).toMatchObject({
      category: 'edit',
      filePath: '/Users/gordon/githome/CC-AGENT/apps/cloud/src/hosts/hub.ts',
      additions: 12,
      deletions: 3,
    });

    const cmdTool = tools.find((m) => m.toolMeta?.toolName === 'run_command');
    expect(cmdTool?.toolMeta?.command).toBe('bash scripts/deploy-prebuilt.sh');
    expect(cmdTool?.endTimestamp).toBe('2026-12-24T07:23:04Z');

    const schedTool = tools.find((m) => m.toolMeta?.toolName === 'schedule');
    expect(schedTool?.toolMeta).toMatchObject({
      category: 'wait',
      summary: '已等待定时唤醒 (25s)',
    });
  });
});
