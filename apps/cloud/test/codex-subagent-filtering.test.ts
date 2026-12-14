import { describe, expect, it } from 'vitest';
import { extractTranscriptHeadMeta, parseExternalTranscript } from '../src/external/routes.js';

describe('Codex / Claude / DSH subagent rollout detection', () => {
  it('flags Codex thread_spawn and internal subagent rollouts while preserving manual /fork threads', () => {
    const subagentJsonl = [
      JSON.stringify({
        timestamp: '2026-12-14T07:02:40.689Z',
        type: 'session_meta',
        payload: {
          id: '01a2735c-5527-7690-a3a5-2689d2f517bb',
          forked_from_id: '01a27356-bf6d-7141-816e-732e26ed8dc9',
          cwd: 'E:\\githome\\chenyuan-v3',
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: '01a27356-bf6d-7141-816e-732e26ed8dc9',
                depth: 1,
                agent_path: null,
                agent_nickname: 'actors',
                agent_role: 'worker',
              },
            },
          },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '/goal gameplay-overview.md' }],
        },
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('codex', subagentJsonl);
    expect(parsed.contextMeta.isSubagent).toBe(true);
    expect(parsed.contextMeta.parentThreadId).toBe('01a27356-bf6d-7141-816e-732e26ed8dc9');
    expect(parsed.contextMeta.agentNickname).toBe('actors');

    const internalJsonl = JSON.stringify({
      type: 'session_meta',
      payload: {
        id: '01a2735c-internal',
        cwd: 'E:\\githome\\chenyuan-v3',
        source: { internal: 'guardian' },
      },
    });
    expect(parseExternalTranscript('codex', internalJsonl).contextMeta.isSubagent).toBe(true);

    // Manual user /fork keeps a top-level vscode/cli source and MUST remain visible
    const manualForkJsonl = [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: '01a2735c-manual-fork',
          forked_from_id: '01a27356-bf6d-7141-816e-732e26ed8dc9',
          cwd: 'E:\\githome\\chenyuan-v3',
          source: 'vscode',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Manual branch exploration' }],
        },
      }),
    ].join('\n');
    expect(parseExternalTranscript('codex', manualForkJsonl).contextMeta.isSubagent).toBeFalsy();
  });

  it('recovers subagent flag from truncated >64KB Codex session_meta headContent', () => {
    const truncatedHead =
      '{"timestamp":"2026-12-14T07:02:40Z","type":"session_meta","payload":{"id":"child-1","cwd":"E:\\\\githome\\\\chenyuan-v3","source":{"subagent":{"thread_spawn":{"parent_thread_id":"root-1","depth":1}}},"base_instructions":"' +
      'x'.repeat(200);
    const meta = extractTranscriptHeadMeta('codex', truncatedHead);
    expect(meta.contextMeta.isSubagent).toBe(true);
  });

  it('flags Claude pure-sidechain and DSH subagent logs', () => {
    const claudeSidechain = [
      JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent task' } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, message: { role: 'assistant', content: 'done' } }),
    ].join('\n');
    expect(parseExternalTranscript('claude', claudeSidechain).contextMeta.isSubagent).toBe(true);

    const dshSub = JSON.stringify({
      type: 'session',
      version: 4,
      id: 'sub-1',
      createdAt: 1765000000000,
      cwd: '/repo',
      origin: 'subagent',
      isSeeded: false,
      delegationDepth: 1,
    });
    expect(parseExternalTranscript('dsh', dshSub).contextMeta.isSubagent).toBe(true);
  });
});
