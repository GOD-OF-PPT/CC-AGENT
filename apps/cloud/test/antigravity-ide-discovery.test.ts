import { describe, expect, it } from 'vitest';
import {
  inspectTranscriptLiveState,
  parseExternalTranscript,
} from '../src/external/transcript.js';

describe('Antigravity Desktop/IDE brain transcript.jsonl parsing & liveness', () => {
  it('parses USER_INPUT, PLANNER_RESPONSE (thinking + tool_calls + assistant reply), GENERIC tool results, cwd, and model/effort', () => {
    const raw = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-18T08:44:56Z',
        content:
          '<USER_REQUEST>\n帮我把当前 mac 上线到 cc-agent\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nActive Workspaces:\n- /Users/gordon/githome/CC-AGENT\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T08:44:58Z',
        model: 'gemini-4-carbon-high',
        thinking: 'Checking local LaunchAgent plist and host.json metadata.',
        tool_calls: [
          {
            name: 'run_command',
            args: { CommandLine: 'cc-host service status', toolSummary: 'Check service status' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-18T08:45:00Z',
        content: 'installed=true running=true PID=71922',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-18T08:45:01Z',
        content: 'Internal hidden system notice should not appear in timeline',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-18T08:45:05Z',
        model: 'gemini-4-carbon-high',
        content: '已将 MAC-DEV 上线到 cc-agent。',
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('antigravity', raw);
    expect(parsed.inferredCwd).toBe('/Users/gordon/githome/CC-AGENT');
    expect(parsed.inferredTitle).toContain('帮我把当前 mac 上线到 cc-agent');
    expect(parsed.contextMeta.detectedModel).toBe('gemini-4-carbon');
    expect(parsed.contextMeta.detectedEffort).toBe('high');

    const roles = parsed.messages.map((m) => m.role);
    expect(roles).toEqual(['user', 'reasoning', 'tool', 'assistant']);
    expect(parsed.messages[0]?.text).toBe('帮我把当前 mac 上线到 cc-agent');
    expect(parsed.messages[1]?.text).toContain('LaunchAgent plist');
    expect(parsed.messages[2]?.toolMeta?.toolName).toBe('run_command');
    expect(parsed.messages[2]?.toolMeta?.outputPreview).toContain('PID=71922');
    expect(parsed.messages[3]?.text).toBe('已将 MAC-DEV 上线到 cc-agent。');

    // Completed final reply -> turnInProgress = false
    const settled = inspectTranscriptLiveState(
      'antigravity',
      raw,
      Date.parse('2026-12-18T08:46:00Z'),
    );
    expect(settled.hasDialogueMessages).toBe(true);
    expect(settled.turnInProgress).toBe(false);

    // Mid-turn with pending tool output -> turnInProgress = true
    const midTurnRaw = raw.split('\n').slice(0, 3).join('\n');
    const live = inspectTranscriptLiveState(
      'antigravity',
      midTurnRaw,
      Date.parse('2026-12-18T08:45:30Z'),
    );
    expect(live.hasDialogueMessages).toBe(true);
    expect(live.turnInProgress).toBe(true);
  });
});
