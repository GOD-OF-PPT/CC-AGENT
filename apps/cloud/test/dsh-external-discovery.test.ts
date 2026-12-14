import { describe, expect, it } from 'vitest';
import {
  inspectTranscriptLiveState,
  isGenericExternalTitle,
  parseDshWorkspacesJson,
  parseExternalTranscript,
} from '../src/external/routes.js';

describe('DeepSeek Harness (dsh) external transcript & workspace discovery', () => {
  const sampleDshJsonl = [
    JSON.stringify({
      type: 'session',
      version: 4,
      id: '019d7000-1111-7222-8333-444455556666',
      createdAt: 1765000000000,
      cwd: 'C:\\Users\\KSG\\demo-repo',
      isSeeded: false,
      delegationDepth: 0,
    }),
    JSON.stringify({
      type: 'request/header',
      seq: 0,
      time: 1765000000500,
      data: {
        reason: 'initial',
        header: {
          config: {
            provider: 'deepseek-official',
            model: 'deepseek-flash',
            reasoningEffort: 'high',
          },
        },
      },
    }),
    JSON.stringify({
      type: 'turn/start',
      seq: 1,
      time: 1765000001000,
      data: { turn: 1 },
    }),
    JSON.stringify({
      type: 'user/message',
      seq: 2,
      time: 1765000001050,
      data: {
        id: 'u-inject',
        role: 'user',
        source: { kind: 'instructions' },
        content: [{ type: 'text', text: 'Synthetic workspace instructions' }],
      },
    }),
    JSON.stringify({
      type: 'user/message',
      seq: 3,
      time: 1765000001100,
      data: {
        id: 'u-1',
        role: 'user',
        source: { kind: 'user' },
        content: [{ type: 'text', text: '检查 auth.ts 里的 token 刷新逻辑' }],
      },
    }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 4,
      time: 1765000002000,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'a-1',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [
            { type: 'reasoning', text: '先读取 auth.ts 文件确认刷新流程' },
            {
              type: 'tool-call',
              id: 'call_1',
              name: 'read_file',
              arguments: JSON.stringify({ path: 'src/auth.ts' }),
            },
          ],
        },
      },
    }),
    JSON.stringify({
      type: 'tool/call',
      seq: 5,
      time: 1765000002010,
      data: {
        turn: 1,
        step: 1,
        callId: 'call_1',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'src/auth.ts' }),
      },
    }),
    JSON.stringify({
      type: 'tool/result',
      seq: 6,
      time: 1765000002300,
      data: {
        turn: 1,
        step: 1,
        message: {
          id: 'tr-1',
          role: 'tool',
          toolCallId: 'call_1',
          isError: false,
          source: { kind: 'tool', callId: 'call_1' },
          content: [{ type: 'text', text: 'export function refreshToken() { return true; }' }],
        },
      },
    }),
    JSON.stringify({
      type: 'assistant/message',
      seq: 7,
      time: 1765000003000,
      data: {
        turn: 1,
        step: 2,
        message: {
          id: 'a-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [{ type: 'text', text: '已检查 `src/auth.ts`，刷新逻辑正常。' }],
        },
      },
    }),
    JSON.stringify({
      type: 'turn/end',
      seq: 8,
      time: 1765000003500,
      data: { turn: 1, reason: { kind: 'completed' } },
    }),
    JSON.stringify({
      type: 'session/title',
      seq: 9,
      time: 1765000004000,
      data: { title: '检查 auth.ts token 刷新', messageSeqs: [3], source: { kind: 'provider' } },
    }),
  ].join('\n');

  it('parses DSH SessionEvent JSONL into user, reasoning, deduplicated tool call/result, assistant, title, cwd, and model', () => {
    const parsed = parseExternalTranscript('dsh', sampleDshJsonl, { idPrefix: 'dsh-test' });
    expect(parsed.inferredCwd).toBe('C:\\Users\\KSG\\demo-repo');
    expect(parsed.inferredTitle).toBe('检查 auth.ts token 刷新');
    expect(parsed.contextMeta.detectedModel).toBe('deepseek-official/deepseek-flash');
    expect(parsed.contextMeta.detectedEffort).toBe('high');

    // Synthetic instruction injection must NOT appear as a user bubble
    const userMsgs = parsed.messages.filter((m) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0]!.text).toContain('检查 auth.ts');

    const reasoningMsgs = parsed.messages.filter((m) => m.role === 'reasoning');
    expect(reasoningMsgs).toHaveLength(1);
    expect(reasoningMsgs[0]!.text).toContain('先读取 auth.ts');

    // Tool call emitted in both assistant/message content and tool/call event must be deduplicated
    const toolMsgs = parsed.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs).toHaveLength(1);
    expect(toolMsgs[0]!.toolMeta?.callId).toBe('call_1');
    expect(toolMsgs[0]!.toolMeta?.outputPreview).toContain('refreshToken');
    expect(toolMsgs[0]!.toolMeta?.isError).toBeFalsy();

    const assistantMsgs = parsed.messages.filter((m) => m.role === 'assistant');
    expect(assistantMsgs).toHaveLength(1);
    expect(assistantMsgs[0]!.text).toContain('刷新逻辑正常');
  });

  it('detects live vs completed DSH turn state authoritatively', () => {
    const completed = inspectTranscriptLiveState('dsh', sampleDshJsonl, 1765000005000);
    expect(completed.hasDialogueMessages).toBe(true);
    expect(completed.turnInProgress).toBe(false);
    expect(completed.lastEventAt?.getTime()).toBe(1765000004000);

    const activeRaw = [
      JSON.stringify({ type: 'turn/start', seq: 1, time: 1765000010000, data: { turn: 2 } }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1765000010100,
        data: { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
      }),
    ].join('\n');
    const active = inspectTranscriptLiveState('dsh', activeRaw, 1765000015000);
    expect(active.hasDialogueMessages).toBe(true);
    expect(active.turnInProgress).toBe(true);
  });

  it('parses DSH storages/workspace.json and recognizes generic DSH titles', () => {
    const wsRaw = JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['ws1', 'ws2'] },
      tables: {
        workspaces: {
          ws1: { path: 'D:\\Projects\\my-game', title: 'My Game', sessionIds: ['s1'] },
          ws2: { path: 'C:\\Users\\KSG\\notes', title: '', sessionIds: [] },
        },
      },
    });
    const list = parseDshWorkspacesJson(wsRaw);
    expect(list).toEqual([
      { path: 'D:\\Projects\\my-game', title: 'My Game' },
      { path: 'C:\\Users\\KSG\\notes' },
    ]);
    expect(isGenericExternalTitle('DSH Session 019d7000')).toBe(true);
    expect(isGenericExternalTitle('登录页表单校验修复')).toBe(false);
  });
});
