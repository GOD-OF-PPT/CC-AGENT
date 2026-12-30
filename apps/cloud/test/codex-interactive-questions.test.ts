import { createWSFrame, type SequencedEventEnvelope, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  ApprovalDecisionError,
  ApprovalService,
  createApprovalRoutes,
  redactSecretQuestionNote,
} from '../src/approvals/routes.js';
import { createDb } from '../src/db/index.js';
import { approvals, auditLogs, hostEvents, hosts, projects, sessions, taskHandoffContracts, tasks } from '../src/db/schema.js';
import {
  parseCodexQuestionReplyTag,
  parseExternalTranscript,
} from '../src/external/transcript.js';
import type { HostHub } from '../src/hosts/hub.js';
import type { PushService } from '../src/push/service.js';
import { SessionService } from '../src/sessions/service.js';

describe('Codex interactive question transcript parsing', () => {
  it('parses request_user_input_async, deduplicates AgentMessage(delivery=async), ignores accepted ack, and matches <send_user_message_question_reply>', () => {
    const callId = 'call_5ce065ab1234';
    const rawJsonl = [
      JSON.stringify({
        timestamp: '2026-12-10T10:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input_async',
          call_id: callId,
          arguments: JSON.stringify({
            questions: [
              {
                title: '请确认 [范围提案 v1](/Users/gordon/work/proposal-v1.md) 的实施边界？',
                options: [
                  '确认 v1，并扩展 E1–E3 的必要跨级链',
                  '仅执行 v1 最小集合',
                ],
              },
            ],
          }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:00:00.500Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'AgentMessage',
            id: callId,
            delivery: 'async',
            questions: [
              {
                title: '请确认 [范围提案 v1](/Users/gordon/work/proposal-v1.md) 的实施边界？',
                options: [
                  '确认 v1，并扩展 E1–E3 的必要跨级链',
                  '仅执行 v1 最小集合',
                ],
              },
            ],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: callId,
          output: JSON.stringify({ accepted: true }),
        },
      }),
    ].join('\n');

    // Before reply: question exists, is async, has no questionAnswers and no raw {"accepted":true} preview
    const unanswered = parseExternalTranscript('codex', rawJsonl);
    expect(unanswered.messages).toHaveLength(1);
    const qMsg = unanswered.messages[0]!;
    expect(qMsg.role).toBe('tool');
    expect(qMsg.toolMeta?.category).toBe('question');
    expect(qMsg.toolMeta?.questionDelivery).toBe('async');
    expect(qMsg.toolMeta?.callId).toBe(callId);
    expect(qMsg.toolMeta?.outputPreview).toBeUndefined();
    expect(qMsg.toolMeta?.questionAnswers).toBeUndefined();
    expect(qMsg.toolMeta?.questions).toHaveLength(1);
    expect(qMsg.toolMeta?.questions?.[0]).toMatchObject({
      id: JSON.stringify(['request_user_input_async', callId, 0]),
      question: '请确认 [范围提案 v1](/Users/gordon/work/proposal-v1.md) 的实施边界？',
      options: [
        { label: '确认 v1，并扩展 E1–E3 的必要跨级链' },
        { label: '仅执行 v1 最小集合' },
      ],
    });

    // After user replies via <send_user_message_question_reply> (emitted in both response_item and event_msg)
    const replyXml = `<send_user_message_question_reply>\n${JSON.stringify([
      {
        questionItemId: JSON.stringify(['request_user_input_async', callId, 0]),
        question: '请确认 [范围提案 v1](/Users/gordon/work/proposal-v1.md) 的实施边界？',
        answer: '确认 v1，并扩展 E1–E3 的必要跨级链',
      },
    ])}\n</send_user_message_question_reply>`;

    const withReplyJsonl = [
      rawJsonl,
      JSON.stringify({
        timestamp: '2026-12-10T10:01:00.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: replyXml }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:01:00.100Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: replyXml,
        },
      }),
    ].join('\n');

    const answered = parseExternalTranscript('codex', withReplyJsonl);
    expect(answered.messages).toHaveLength(2);
    expect(answered.messages[0]?.toolMeta?.questionAnswers).toEqual([
      {
        questionItemId: JSON.stringify(['request_user_input_async', callId, 0]),
        question: '请确认 [范围提案 v1](/Users/gordon/work/proposal-v1.md) 的实施边界？',
        answer: '确认 v1，并扩展 E1–E3 的必要跨级链',
      },
    ]);
    // User bubble is cleanly formatted without raw XML/JSON and deduplicated across response_item & event_msg
    expect(answered.messages[1]?.role).toBe('user');
    expect(answered.messages[1]?.text).toBe('已回答提问：确认 v1，并扩展 E1–E3 的必要跨级链');
    expect(answered.messages[1]?.text).not.toContain('send_user_message_question_reply');
  });

  it('emits question card from standalone AgentMessage(delivery=async) when function_call is outside chunk', () => {
    const rawJsonl = JSON.stringify({
      timestamp: '2026-12-10T10:05:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: {
          type: 'AgentMessage',
          id: 'call_chunk_only_1',
          delivery: 'async',
          questions: [
            {
              title: '本周是否有阻碍需要提前同步？',
              options: null,
            },
          ],
        },
      },
    });
    const parsed = parseExternalTranscript('codex', rawJsonl);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0]?.role).toBe('tool');
    expect(parsed.messages[0]?.toolMeta?.category).toBe('question');
    expect(parsed.messages[0]?.toolMeta?.questionDelivery).toBe('async');
    expect(parsed.messages[0]?.toolMeta?.questions?.[0]).toMatchObject({
      id: JSON.stringify(['request_user_input_async', 'call_chunk_only_1', 0]),
      question: '本周是否有阻碍需要提前同步？',
      options: [],
    });
  });

  it('masks isSecret answers in blocking request_user_input tool outputs', () => {
    const rawJsonl = [
      JSON.stringify({
        timestamp: '2026-12-10T10:10:00.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input',
          call_id: 'call_blk_1',
          arguments: JSON.stringify({
            questions: [
              { id: 'env', header: '环境', question: '选择目标环境', isOther: false, options: [{ label: 'Staging' }, { label: 'Prod' }] },
              { id: 'token', header: '凭证', question: '请输入部署密钥', isSecret: true, options: null },
            ],
          }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:10:10.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_blk_1',
          output: JSON.stringify({
            answers: {
              env: { answers: ['Staging'] },
              token: { answers: ['super-top-secret-password-999'] },
            },
          }),
        },
      }),
    ].join('\n');

    const parsed = parseExternalTranscript('codex', rawJsonl);
    expect(parsed.messages).toHaveLength(1);
    const meta = parsed.messages[0]?.toolMeta;
    expect(meta?.category).toBe('question');
    expect(meta?.questionDelivery).toBe('blocking');
    expect(meta?.questions?.[0]?.isOther).toBe(false);
    expect(meta?.questions?.[1]?.isSecret).toBe(true);
    expect(meta?.questionAnswers).toEqual([
      { questionItemId: 'env', question: '选择目标环境', answer: 'Staging' },
      { questionItemId: 'token', question: '请输入部署密钥', answer: '••••••', isSecret: true },
    ]);
  });

  it('parses reply tags preserving surrounding user prose', () => {
    const parsed = parseCodexQuestionReplyTag(
      '补充说明\n<send_user_message_question_reply>[{"questionItemId":"[\\"request_user_input_async\\",\\"call_1\\",0]","question":"Q1","answer":"A1"}]</send_user_message_question_reply>',
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.callIds).toEqual(['call_1']);
    expect(parsed?.formattedText).toBe('补充说明\n\n已回答提问：A1');
  });
});

describe('ApprovalService secret redaction and remote resolution', () => {
  it.each(['isSecret', 'is_secret', 'sensitive', 'password', 'secret'])(
    'rebuilds mixed receipts from original IDs for %s, even with duplicate labels',
    (flag) => {
      const marker = 'synthetic-answer-44';
      const questions = [
        { id: 'visible', question: '同题', header: '同名' },
        { id: 'hidden', prompt: '同题', header: '同名', [flag]: true },
        { id: 'other', title: '其他', header: '同名' },
      ];
      const raw = { toolCall: { rawInput: { questions } } };
      const note = JSON.stringify({
        answersById: { visible: ['公开'], hidden: [marker], extra: [marker] },
        answersByIndex: [
          { id: 'hidden', index: 1, isSecret: false, question: marker, answers: [marker], extra: marker },
          { id: 'visible', index: 0, answers: ['公开'], header: marker },
          { id: 'other', index: 2, answers: [] },
        ],
        answers: { 同题: marker, 同名: marker, hidden: marker, extra: marker },
        summary: '•••••• ' + marker,
        extra: marker,
      });
      const saved = redactSecretQuestionNote(note, raw)!;
      expect(saved).not.toContain(marker);
      expect(JSON.parse(saved)).toMatchObject({
        answersById: { visible: ['公开'], hidden: ['••••••'] },
        answersByIndex: [
          { id: 'visible', answers: ['公开'] },
          { id: 'hidden', answers: ['••••••'], isSecret: true },
          { id: 'other', answers: [] },
        ],
        answers: { 同题: '••••••', 同名: '••••••' },
      });
      expect(redactSecretQuestionNote(saved, raw)).toBe(saved);
      expect(redactSecretQuestionNote(marker, raw)).toBe('••••••');
      expect(redactSecretQuestionNote('用户跳过提问', raw)).toBe('用户跳过提问');
      expect(redactSecretQuestionNote(undefined, raw)).toBeNull();
    },
  );

  it('redacts isSecret question answers in stored note while keeping non-secret answers intact', () => {
    const rawInput = {
      questions: [
        { id: 'q_mode', header: '模式', question: '发布方式', isOther: false, options: [{ label: '灰度' }] },
        { id: 'q_secret', header: 'API 密钥', question: '输入服务 Token', isSecret: true, options: null },
      ],
    };
    const plainPayload = JSON.stringify({
      answers: {
        发布方式: '灰度',
        '输入服务 Token': 'my-real-secret-value',
      },
      answersById: {
        q_mode: ['灰度'],
        q_secret: ['my-real-secret-value'],
      },
      answersByIndex: [
        { index: 0, header: '模式', question: '发布方式', answers: ['灰度'] },
        { index: 1, header: 'API 密钥', question: '输入服务 Token', answers: ['my-real-secret-value'] },
      ],
      summary: '- 模式: 灰度\n- API 密钥: my-real-secret-value',
    });

    const redacted = redactSecretQuestionNote(plainPayload, rawInput);
    expect(redacted).toBeTruthy();
    expect(redacted).not.toContain('my-real-secret-value');
    const obj = JSON.parse(redacted!) as Record<string, unknown>;
    expect((obj.answers as Record<string, string>)['发布方式']).toBe('灰度');
    expect((obj.answers as Record<string, string>)['输入服务 Token']).toBe('••••••');
    expect((obj.answersById as Record<string, string[]>).q_secret).toEqual(['••••••']);
    expect(obj.summary).toBe('- 模式: 灰度\n- API 密钥: ••••••');
  });

  it('sends plaintext note to Host RPC, masks DB + broadcast note, and clears approval on approval_resolved_remotely', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_q1',
        name: 'Test Host',
        os: 'darwin',
        arch: 'arm64',
        version: '0.3.5',
        tokenHash: 'hash',
        online: true,
      });
      await db.insert(projects).values({
        id: 'proj_q1',
        hostId: 'host_q1',
        name: 'Proj',
        repoPath: '/tmp/proj',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values({
        id: 'task_q1',
        projectId: 'proj_q1',
        hostId: 'host_q1',
        title: 'Question Task',
        status: 'running',
        harness: 'codex',
        model: 'gpt-6.2-sol',
      });
      await db.insert(sessions).values({
        id: 'ses_q1',
        taskId: 'task_q1',
        hostId: 'host_q1',
        harness: 'codex',
        model: 'gpt-6.2-sol',
        status: 'running',
      });

      let hostEventListener: ((hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) | null = null;
      const sentToHost: WSFrame[] = [];
      const broadcasts: WSFrame[] = [];

      const fakeHub = {
        onHostEvent(fn: (hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) {
          hostEventListener = fn;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost(_hostId: string, frame: WSFrame) {
          sentToHost.push(frame);
          return { ok: true };
        },
      } as unknown as HostHub;

      const fakePush = {
        async notifyOwner() {},
      } as unknown as PushService;

      const svc = new ApprovalService(db, fakeHub, fakePush);

      // 1. Trigger a blocking secret user_question approval
      await hostEventListener!('host_q1', {
        hostId: 'host_q1',
        taskId: 'task_q1',
        sessionId: 'ses_q1',
        seq: 1,
        eventType: 'approval_request',
        timestamp: new Date().toISOString(),
        payload: {
          rpcRequestId: 'rpc_secret_1',
          harness: 'codex',
          category: 'user_question',
          title: '输入部署密钥',
          rawInput: {
            questions: [
              { id: 'sec', header: '密钥', question: '输入密钥', sensitive: true, options: null },
            ],
          },
        },
      });

      const [pendingAp] = await db.select().from(approvals).where(eq(approvals.rpcRequestId, 'rpc_secret_1'));
      expect(pendingAp).toBeTruthy();

      const plainNote = JSON.stringify({
        answers: { 输入密钥: 'REAL-SECRET-XYZ' },
        answersById: { sec: ['REAL-SECRET-XYZ'] },
        answersByIndex: [{ index: 0, header: '密钥', question: '输入密钥', answers: ['REAL-SECRET-XYZ'] }],
        summary: '- 密钥: REAL-SECRET-XYZ',
      });

      await svc.decide(pendingAp!.id, 'allow_once', plainNote, 'admin');

      // Host receives plaintext
      expect(sentToHost).toHaveLength(1);
      expect((sentToHost[0]!.payload as { note?: string }).note).toBe(plainNote);

      // DB and broadcast receive masked copy
      const [savedAp] = await db.select().from(approvals).where(eq(approvals.id, pendingAp!.id));
      expect(savedAp?.decisionNote).not.toContain('REAL-SECRET-XYZ');
      expect(savedAp?.decisionNote).toContain('••••••');

      const decideBroadcast = broadcasts[broadcasts.length - 1]!;
      expect((decideBroadcast.payload as { note?: string }).note).not.toContain('REAL-SECRET-XYZ');
      expect((decideBroadcast.payload as { note?: string }).note).toContain('••••••');

      // 2. Trigger another approval and resolve it remotely via serverRequest/resolved status event
      await hostEventListener!('host_q1', {
        hostId: 'host_q1',
        taskId: 'task_q1',
        sessionId: 'ses_q1',
        seq: 2,
        eventType: 'approval_request',
        timestamp: new Date().toISOString(),
        payload: {
          rpcRequestId: 'rpc_remote_2',
          harness: 'codex',
          category: 'user_question',
          title: '远端已答问题',
          rawInput: { questions: [{ id: 'q2', question: '继续吗？', options: [{ label: '是' }] }] },
        },
      });

      const sibling = {
        hostId: 'host_q1',
        taskId: 'task_q1',
        sessionId: 'ses_q1',
        harness: 'codex',
        status: 'pending',
      };
      await db.insert(approvals).values({
        ...sibling,
        id: 'apr_proposal',
        rpcRequestId: 'mcp_proposal',
        category: 'optimization_review',
        title: '优化提案',
      });
      const remoteEvent: SequencedEventEnvelope = {
        hostId: 'host_q1',
        taskId: 'task_q1',
        sessionId: 'ses_q1',
        seq: 3,
        eventType: 'status',
        ts: new Date().toISOString(),
        payload: {
          kind: 'approval_resolved_remotely',
          rpcRequestId: 'rpc_remote_2',
        },
      };
      broadcasts.length = 0;
      await hostEventListener!('host_q1', remoteEvent);
      await hostEventListener!('host_q1', remoteEvent);

      const [remoteAp] = await db.select().from(approvals).where(eq(approvals.rpcRequestId, 'rpc_remote_2'));
      expect(remoteAp?.status).toBe('denied');
      expect(remoteAp?.decisionNote).toBe('已在远端/桌面端处理');

      const [updatedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_q1'));
      expect(updatedTask?.status).toBe('running');
      expect(broadcasts).toMatchObject([
        {
          type: 'approval.updated',
          payload: {
            approvalId: remoteAp!.id,
            taskId: 'task_q1',
            sessionId: 'ses_q1',
            status: 'denied',
            decision: 'deny',
            note: remoteAp!.decisionNote,
            decisionNote: remoteAp!.decisionNote,
          },
        },
        { type: 'task.updated', payload: { taskId: 'task_q1', status: 'running' } },
      ]);

      // A session-wide settlement can claim a late CLI approval without reviving the cancelled task.
      await db.update(tasks).set({ status: 'cancelled' }).where(eq(tasks.id, 'task_q1'));
      await db.insert(approvals).values({
        ...sibling,
        id: 'apr_late',
        rpcRequestId: 'rpc_late',
        category: 'tool_permission',
        title: '迟到的审批',
      });
      broadcasts.length = 0;
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 4,
        payload: { kind: 'approval_resolved_remotely' },
      });
      const [proposal] = await db.select().from(approvals).where(eq(approvals.id, 'apr_proposal'));
      const [cancelled] = await db.select().from(tasks).where(eq(tasks.id, 'task_q1'));
      expect(proposal?.status).toBe('pending');
      expect(cancelled?.status).toBe('cancelled');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_late', status: 'denied' } },
      ]);

      // Session status matrix & mcp_/blocking guards under approval_resolved_remotely:
      // failed -> failed, ended/idle -> review, starting/waiting_approval -> running only when no blocking CLI approval remains.
      await db.insert(tasks).values([
        { id: 'task_ws_failed', projectId: 'proj_q1', hostId: 'host_q1', title: 'WS Failed', status: 'waiting_approval', harness: 'codex', model: 'gpt-6.2-sol' },
        { id: 'task_ws_ended', projectId: 'proj_q1', hostId: 'host_q1', title: 'WS Ended', status: 'waiting_approval', harness: 'codex', model: 'gpt-6.2-sol' },
        { id: 'task_ws_idle', projectId: 'proj_q1', hostId: 'host_q1', title: 'WS Idle', status: 'waiting_approval', harness: 'codex', model: 'gpt-6.2-sol' },
        { id: 'task_ws_starting', projectId: 'proj_q1', hostId: 'host_q1', title: 'WS Starting', status: 'waiting_approval', harness: 'codex', model: 'gpt-6.2-sol' },
        { id: 'task_ws_mcp_block', projectId: 'proj_q1', hostId: 'host_q1', title: 'WS MCP Block', status: 'waiting_approval', harness: 'codex', model: 'gpt-6.2-sol' },
      ]);
      await db.insert(sessions).values([
        { id: 'ses_ws_failed', taskId: 'task_ws_failed', hostId: 'host_q1', harness: 'codex', model: 'gpt-6.2-sol', status: 'failed' },
        { id: 'ses_ws_ended', taskId: 'task_ws_ended', hostId: 'host_q1', harness: 'codex', model: 'gpt-6.2-sol', status: 'waiting_approval', endedAt: new Date() },
        { id: 'ses_ws_idle', taskId: 'task_ws_idle', hostId: 'host_q1', harness: 'codex', model: 'gpt-6.2-sol', status: 'idle' },
        { id: 'ses_ws_starting', taskId: 'task_ws_starting', hostId: 'host_q1', harness: 'codex', model: 'gpt-6.2-sol', status: 'starting' },
        { id: 'ses_ws_mcp_block', taskId: 'task_ws_mcp_block', hostId: 'host_q1', harness: 'codex', model: 'gpt-6.2-sol', status: 'waiting_approval' },
      ]);
      await db.insert(approvals).values([
        { ...sibling, id: 'apr_ws_failed_cli', taskId: 'task_ws_failed', sessionId: 'ses_ws_failed', rpcRequestId: 'rpc_ws_failed_cli', category: 'tool_permission', title: 'failed 会话审批' },
        { ...sibling, id: 'apr_ws_failed_opt', taskId: 'task_ws_failed', sessionId: 'ses_ws_failed', rpcRequestId: 'mcp_ws_failed_opt', category: 'optimization_review', title: 'failed 会话优化提案' },
        { ...sibling, id: 'apr_ws_ended_cli', taskId: 'task_ws_ended', sessionId: 'ses_ws_ended', rpcRequestId: 'rpc_ws_ended_cli', category: 'tool_permission', title: 'ended 会话审批' },
        { ...sibling, id: 'apr_ws_idle_cli', taskId: 'task_ws_idle', sessionId: 'ses_ws_idle', rpcRequestId: 'rpc_ws_idle_cli', category: 'tool_permission', title: 'idle 会话审批' },
        { ...sibling, id: 'apr_ws_starting_1', taskId: 'task_ws_starting', sessionId: 'ses_ws_starting', rpcRequestId: 'rpc_ws_starting_1', category: 'tool_permission', title: 'starting 审批 1' },
        { ...sibling, id: 'apr_ws_starting_2', taskId: 'task_ws_starting', sessionId: 'ses_ws_starting', rpcRequestId: 'rpc_ws_starting_2', category: 'tool_permission', title: 'starting 审批 2' },
        { ...sibling, id: 'apr_ws_starting_opt', taskId: 'task_ws_starting', sessionId: 'ses_ws_starting', rpcRequestId: 'mcp_ws_starting_opt', category: 'optimization_review', title: 'starting 优化提案' },
        { ...sibling, id: 'apr_ws_mcp_ask', taskId: 'task_ws_mcp_block', sessionId: 'ses_ws_mcp_block', rpcRequestId: 'mcp_ws_ask_block', category: 'ask_human', title: '非优化类 mcp_ 门禁' },
      ]);

      // failed session -> task settles to failed; mcp_ optimization_review stays pending without blocking.
      broadcasts.length = 0;
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 5,
        taskId: 'task_ws_failed',
        sessionId: 'ses_ws_failed',
        payload: { kind: 'approval_resolved_remotely', rpcRequestId: 'rpc_ws_failed_cli' },
      });
      const [wsFailedCli] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_failed_cli'));
      const [wsFailedOpt] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_failed_opt'));
      const [wsFailedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ws_failed'));
      expect(wsFailedCli).toMatchObject({ status: 'denied', decisionNote: '已在远端/桌面端处理' });
      expect(wsFailedOpt?.status).toBe('pending');
      expect(wsFailedTask?.status).toBe('failed');
      expect(broadcasts).toMatchObject([
        {
          type: 'approval.updated',
          payload: {
            approvalId: 'apr_ws_failed_cli',
            sessionId: 'ses_ws_failed',
            status: 'denied',
            decisionNote: '已在远端/桌面端处理',
          },
        },
        { type: 'task.updated', payload: { taskId: 'task_ws_failed', status: 'failed' } },
      ]);

      // Ended (endedAt set even while waiting_approval) and idle sessions settle waiting tasks to review.
      broadcasts.length = 0;
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 6,
        taskId: 'task_ws_ended',
        sessionId: 'ses_ws_ended',
        payload: { kind: 'approval_resolved_remotely', rpcRequestId: 'rpc_ws_ended_cli' },
      });
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 7,
        taskId: 'task_ws_idle',
        sessionId: 'ses_ws_idle',
        payload: { kind: 'approval_resolved_remotely', rpcRequestId: 'rpc_ws_idle_cli' },
      });
      const [wsEndedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ws_ended'));
      const [wsIdleTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ws_idle'));
      expect(wsEndedTask?.status).toBe('review');
      expect(wsIdleTask?.status).toBe('review');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_ws_ended_cli', sessionId: 'ses_ws_ended' } },
        { type: 'task.updated', payload: { taskId: 'task_ws_ended', status: 'review' } },
        { type: 'approval.updated', payload: { approvalId: 'apr_ws_idle_cli', sessionId: 'ses_ws_idle' } },
        { type: 'task.updated', payload: { taskId: 'task_ws_idle', status: 'review' } },
      ]);

      // Session-wide settle leaves mcp_ ask_human approvals untouched (notLike rpcRequestId 'mcp_%'),
      // and a targeted mcp_ event is a no-op.
      broadcasts.length = 0;
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 8,
        taskId: 'task_ws_mcp_block',
        sessionId: 'ses_ws_mcp_block',
        payload: { kind: 'approval_resolved_remotely' },
      });
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 9,
        taskId: 'task_ws_mcp_block',
        sessionId: 'ses_ws_mcp_block',
        payload: { kind: 'approval_resolved_remotely', rpcRequestId: 'mcp_ws_ask_block' },
      });
      const [wsMcpAsk] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_mcp_ask'));
      const [wsMcpBlockTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ws_mcp_block'));
      expect(wsMcpAsk?.status).toBe('pending');
      expect(wsMcpBlockTask?.status).toBe('waiting_approval');
      expect(broadcasts).toHaveLength(0);

      // starting session: sibling CLI approval keeps waiting_approval; once cleared, mcp_ optimization_review does not block running.
      broadcasts.length = 0;
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 10,
        taskId: 'task_ws_starting',
        sessionId: 'ses_ws_starting',
        payload: { kind: 'approval_resolved_remotely', rpcRequestId: 'rpc_ws_starting_1' },
      });
      const [startAp1] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_starting_1'));
      const [startAp2Before] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_starting_2'));
      const [startTaskBefore] = await db.select().from(tasks).where(eq(tasks.id, 'task_ws_starting'));
      expect(startAp1?.status).toBe('denied');
      expect(startAp2Before?.status).toBe('pending');
      expect(startTaskBefore?.status).toBe('waiting_approval');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_ws_starting_1', sessionId: 'ses_ws_starting' } },
      ]);

      broadcasts.length = 0;
      await hostEventListener!('host_q1', {
        ...remoteEvent,
        seq: 11,
        taskId: 'task_ws_starting',
        sessionId: 'ses_ws_starting',
        payload: { kind: 'approval_resolved_remotely', rpcRequestId: 'rpc_ws_starting_2' },
      });
      const [startAp2] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_starting_2'));
      const [startOpt] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ws_starting_opt'));
      const [startTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ws_starting'));
      expect(startAp2?.status).toBe('denied');
      expect(startOpt?.status).toBe('pending');
      expect(startTask?.status).toBe('running');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_ws_starting_2', sessionId: 'ses_ws_starting' } },
        { type: 'task.updated', payload: { taskId: 'task_ws_starting', status: 'running' } },
      ]);
      void createWSFrame;
    } finally {
      await dbHandle.close();
    }
  });

  it('claims pending approvals atomically under concurrent decide calls, preserves waiting_approval until last pending resolves, and never resurrects cancelled tasks', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({ id: 'host_atomic', name: 'Atomic Host', os: 'darwin', arch: 'arm64', version: '0.4.22', tokenHash: 'hash_atomic', online: true });
      await db.insert(projects).values({ id: 'proj_atomic', hostId: 'host_atomic', name: 'Proj Atomic', repoPath: '/tmp/proj-atomic', defaultBranch: 'main' });
      await db.insert(tasks).values([
        { id: 'task_multi_apr', projectId: 'proj_atomic', hostId: 'host_atomic', title: 'Multi Approval Task', status: 'waiting_approval', harness: 'codex', model: 'gpt-6.2-sol' },
        { id: 'task_cancelled_apr', projectId: 'proj_atomic', hostId: 'host_atomic', title: 'Cancelled Task', status: 'cancelled', harness: 'codex', model: 'gpt-6.2-sol' },
      ]);

      const sentToHost: WSFrame[] = [];
      const broadcasts: WSFrame[] = [];
      const fakeHub = {
        onHostEvent() {},
        broadcastToClients(frame: WSFrame) { broadcasts.push(frame); },
        async requestHost(_hostId: string, frame: WSFrame) { sentToHost.push(frame); return { ok: true }; },
      } as unknown as HostHub;
      const svc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);

      await db.insert(approvals).values([
        { id: 'apr_atomic_1', taskId: 'task_multi_apr', sessionId: 'ses_atomic_1', hostId: 'host_atomic', harness: 'codex', rpcRequestId: 'rpc_atomic_1', category: 'tool_permission', title: 'Command 1', status: 'pending' },
        { id: 'apr_atomic_2', taskId: 'task_multi_apr', sessionId: 'ses_atomic_1', hostId: 'host_atomic', harness: 'codex', rpcRequestId: 'rpc_atomic_2', category: 'tool_permission', title: 'Command 2', status: 'pending' },
        { id: 'apr_cancelled_1', taskId: 'task_cancelled_apr', sessionId: 'ses_cancelled_1', hostId: 'host_atomic', harness: 'codex', rpcRequestId: 'rpc_cancelled_1', category: 'tool_permission', title: 'Orphaned Command', status: 'pending' },
      ]);

      // 1. Concurrent decide calls -> exactly ONE wins and forwards session.approve once
      const results = await Promise.allSettled([
        svc.decide('apr_atomic_1', 'allow_once', undefined, 'owner'),
        svc.decide('apr_atomic_1', 'allow_once', undefined, 'owner'),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(sentToHost).toHaveLength(1);

      // 2. While apr_atomic_2 is still pending, task MUST stay `waiting_approval`
      let [multiTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_multi_apr'));
      expect(multiTask?.status).toBe('waiting_approval');

      // 3. Resolving final pending approval transitions task to `running` and broadcasts task.updated
      await svc.decide('apr_atomic_2', 'allow_once', undefined, 'owner');
      [multiTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_multi_apr'));
      expect(multiTask?.status).toBe('running');
      expect(broadcasts.some((f) => f.type === 'task.updated' && (f.payload as { taskId?: string; status?: string })?.taskId === 'task_multi_apr' && (f.payload as { status?: string })?.status === 'running')).toBe(true);

      // 4. Resolving an orphaned approval on a `cancelled` task MUST NOT resurrect it to `running`
      await svc.decide('apr_cancelled_1', 'allow_once', undefined, 'owner');
      const [cancelledTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_cancelled_apr'));
      expect(cancelledTask?.status).toBe('cancelled');
    } finally {
      await dbHandle.close();
    }
  });

  it('rolls back pending & returns 503/504 on host offline or RPC timeout, and permanently converges 409 on inactive session or remotely resolved request', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_rpc_guard',
        name: 'RPC Guard Host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.25',
        tokenHash: 'hash_rpc_guard',
        online: true,
      });
      await db.insert(projects).values({
        id: 'proj_rpc_guard',
        hostId: 'host_rpc_guard',
        name: 'Proj RPC Guard',
        repoPath: '/tmp/proj-rpc-guard',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values([
        {
          id: 'task_retry_apr',
          projectId: 'proj_rpc_guard',
          hostId: 'host_rpc_guard',
          title: 'Transient Offline & Timeout Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_dead_ses_apr',
          projectId: 'proj_rpc_guard',
          hostId: 'host_rpc_guard',
          title: 'Dead Session Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_remote_apr',
          projectId: 'proj_rpc_guard',
          hostId: 'host_rpc_guard',
          title: 'Remote Resolved Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
      ]);
      await db.insert(sessions).values([
        {
          id: 'ses_retry_1',
          taskId: 'task_retry_apr',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
        {
          id: 'ses_dead_1',
          taskId: 'task_dead_ses_apr',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
        {
          id: 'ses_remote_1',
          taskId: 'task_remote_apr',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'waiting_approval',
        },
      ]);

      let online = false;
      let nextRpcBehavior: 'ok' | 'timeout' | 'session_inactive' | 'not_pending' = 'ok';
      const broadcasts: WSFrame[] = [];
      const fakeHub = {
        onHostEvent() {},
        isHostOnline() {
          return online;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost() {
          if (!online) throw new Error('Host host_rpc_guard is offline');
          if (nextRpcBehavior === 'timeout') {
            throw new Error('Host RPC session.approve timed out after 10000ms');
          }
          if (nextRpcBehavior === 'session_inactive') {
            throw new Error('session ses_dead_1 not active');
          }
          if (nextRpcBehavior === 'not_pending') {
            throw new Error('approval request rpc_remote_gone not pending');
          }
          return { resolved: true };
        },
      } as unknown as HostHub;

      const svc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { user: { id: 'u1', username: 'owner' } } as never);
        await next();
      });
      app.route('/api/approvals', createApprovalRoutes(db, svc));

      await db.insert(approvals).values([
        {
          id: 'apr_retry_1',
          taskId: 'task_retry_apr',
          sessionId: 'ses_retry_1',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          rpcRequestId: 'rpc_retry_1',
          category: 'tool_permission',
          title: '执行迁移脚本',
          status: 'pending',
        },
        {
          id: 'apr_dead_1',
          taskId: 'task_dead_ses_apr',
          sessionId: 'ses_dead_1',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          rpcRequestId: 'rpc_dead_1',
          category: 'tool_permission',
          title: '死亡会话审批',
          status: 'pending',
        },
        {
          id: 'apr_mcp_protected',
          taskId: 'task_dead_ses_apr',
          sessionId: 'ses_dead_1',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          rpcRequestId: 'mcp_opt_keep_alive',
          category: 'optimization_review',
          title: '无状态云端审查卡',
          status: 'pending',
        },
        {
          id: 'apr_remote_gone',
          taskId: 'task_remote_apr',
          sessionId: 'ses_remote_1',
          hostId: 'host_rpc_guard',
          harness: 'codex',
          rpcRequestId: 'rpc_remote_gone',
          category: 'user_question',
          title: '桌面端已答提问',
          status: 'pending',
        },
      ]);

      // 1. Offline -> 503, rolled back to pending, task stays waiting_approval, zero false broadcasts
      const r503 = await app.request('/api/approvals/apr_retry_1/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny_with_note', note: '保留草稿一' }),
      });
      expect(r503.status).toBe(503);
      let [retryAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_retry_1'));
      let [retryTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_retry_apr'));
      expect(retryAp?.status).toBe('pending');
      expect(retryAp?.decisionNote).toBeNull();
      expect(retryTask?.status).toBe('waiting_approval');
      expect(broadcasts).toHaveLength(0);

      // 2. Host online but RPC times out -> 504, rolled back to pending, task stays waiting_approval
      online = true;
      nextRpcBehavior = 'timeout';
      const r504 = await app.request('/api/approvals/apr_retry_1/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny_with_note', note: '保留草稿二' }),
      });
      expect(r504.status).toBe(504);
      [retryAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_retry_1'));
      [retryTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_retry_apr'));
      expect(retryAp?.status).toBe('pending');
      expect(retryAp?.decisionNote).toBeNull();
      expect(retryTask?.status).toBe('waiting_approval');
      expect(broadcasts).toHaveLength(0);

      // 3. In-place retry after host responds -> 200 OK, resolved & task moves to running!
      nextRpcBehavior = 'ok';
      const r200 = await app.request('/api/approvals/apr_retry_1/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny_with_note', note: '保留草稿二' }),
      });
      expect(r200.status).toBe(200);
      [retryAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_retry_1'));
      [retryTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_retry_apr'));
      expect(retryAp?.status).toBe('denied');
      expect(retryAp?.decisionNote).toBe('保留草稿二');
      expect(retryTask?.status).toBe('running');

      // 4. Dead CLI session -> 409, approval invalidated, session interrupted, task -> review, mcp_ sibling preserved!
      nextRpcBehavior = 'session_inactive';
      await expect(svc.decide('apr_dead_1', 'allow_once', undefined, 'owner')).rejects.toBeInstanceOf(
        ApprovalDecisionError,
      );
      const [deadAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_dead_1'));
      const [mcpSib] = await db.select().from(approvals).where(eq(approvals.id, 'apr_mcp_protected'));
      const [deadSes] = await db.select().from(sessions).where(eq(sessions.id, 'ses_dead_1'));
      const [deadTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_dead_ses_apr'));
      expect(deadAp?.status).toBe('denied');
      expect(deadAp?.decisionNote).toBe('已失效（宿主机会话已结束）');
      expect(mcpSib?.status).toBe('pending');
      expect(deadSes?.status).toBe('interrupted');
      expect(deadTask?.status).toBe('review');

      // 5. Approval not pending on active session -> 409, marked 已在远端/桌面端处理, task converges to running
      nextRpcBehavior = 'not_pending';
      broadcasts.length = 0;
      const r409Remote = await app.request('/api/approvals/apr_remote_gone/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      expect(r409Remote.status).toBe(409);
      const [remoteGoneAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_remote_gone'));
      const [remoteTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_remote_apr'));
      expect(remoteGoneAp?.status).toBe('denied');
      expect(remoteGoneAp?.decisionNote).toBe('已在远端/桌面端处理');
      expect(remoteTask?.status).toBe('running');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_remote_gone', sessionId: 'ses_remote_1' } },
        { type: 'task.updated', payload: { taskId: 'task_remote_apr', status: 'running' } },
      ]);

      // 6. Remote-settled status matrix across session states:
      // failed/ended sessions keep the session_inactive cascade contract (failed -> failed, waiting_approval+endedAt -> review),
      // while active idle -> review and active waiting_approval -> running (ignoring mcp_ optimization_review, respecting sibling CLI blocks).
      await db.insert(tasks).values([
        { id: 'task_http_failed_remote', projectId: 'proj_rpc_guard', hostId: 'host_rpc_guard', title: 'HTTP Failed Remote', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4' },
        { id: 'task_http_ended_remote', projectId: 'proj_rpc_guard', hostId: 'host_rpc_guard', title: 'HTTP Ended Remote', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4' },
        { id: 'task_http_idle_remote', projectId: 'proj_rpc_guard', hostId: 'host_rpc_guard', title: 'HTTP Idle Remote', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4' },
        { id: 'task_http_wait_opt_remote', projectId: 'proj_rpc_guard', hostId: 'host_rpc_guard', title: 'HTTP Wait Opt Remote', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4' },
        { id: 'task_http_wait_sib_remote', projectId: 'proj_rpc_guard', hostId: 'host_rpc_guard', title: 'HTTP Wait Sibling Remote', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4' },
      ]);
      await db.insert(sessions).values([
        { id: 'ses_http_failed_remote', taskId: 'task_http_failed_remote', hostId: 'host_rpc_guard', harness: 'codex', model: 'gpt-5.4', status: 'failed' },
        { id: 'ses_http_ended_remote', taskId: 'task_http_ended_remote', hostId: 'host_rpc_guard', harness: 'codex', model: 'gpt-5.4', status: 'waiting_approval', endedAt: new Date() },
        { id: 'ses_http_idle_remote', taskId: 'task_http_idle_remote', hostId: 'host_rpc_guard', harness: 'codex', model: 'gpt-5.4', status: 'idle' },
        { id: 'ses_http_wait_opt_remote', taskId: 'task_http_wait_opt_remote', hostId: 'host_rpc_guard', harness: 'codex', model: 'gpt-5.4', status: 'waiting_approval' },
        { id: 'ses_http_wait_sib_remote', taskId: 'task_http_wait_sib_remote', hostId: 'host_rpc_guard', harness: 'codex', model: 'gpt-5.4', status: 'waiting_approval' },
      ]);
      await db.insert(approvals).values([
        { id: 'apr_http_failed_remote', taskId: 'task_http_failed_remote', sessionId: 'ses_http_failed_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'rpc_http_failed_remote', category: 'tool_permission', title: 'failed 会话远端已决', status: 'pending' },
        { id: 'apr_http_failed_opt', taskId: 'task_http_failed_remote', sessionId: 'ses_http_failed_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'mcp_http_failed_opt', category: 'optimization_review', title: 'failed 会话优化提案', status: 'pending' },
        { id: 'apr_http_ended_remote', taskId: 'task_http_ended_remote', sessionId: 'ses_http_ended_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'rpc_http_ended_remote', category: 'tool_permission', title: 'ended 会话远端已决', status: 'pending' },
        { id: 'apr_http_idle_remote', taskId: 'task_http_idle_remote', sessionId: 'ses_http_idle_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'rpc_http_idle_remote', category: 'tool_permission', title: 'idle 会话远端已决', status: 'pending' },
        { id: 'apr_http_wait_opt_remote', taskId: 'task_http_wait_opt_remote', sessionId: 'ses_http_wait_opt_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'rpc_http_wait_opt_remote', category: 'tool_permission', title: 'waiting_approval 会话远端已决', status: 'pending' },
        { id: 'apr_http_wait_opt_proposal', taskId: 'task_http_wait_opt_remote', sessionId: 'ses_http_wait_opt_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'mcp_http_wait_opt_proposal', category: 'optimization_review', title: 'waiting_approval 会话优化提案', status: 'pending' },
        { id: 'apr_http_wait_sib_1', taskId: 'task_http_wait_sib_remote', sessionId: 'ses_http_wait_sib_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'rpc_http_wait_sib_1', category: 'tool_permission', title: '伴生目标审批', status: 'pending' },
        { id: 'apr_http_wait_sib_2', taskId: 'task_http_wait_sib_remote', sessionId: 'ses_http_wait_sib_remote', hostId: 'host_rpc_guard', harness: 'codex', rpcRequestId: 'rpc_http_wait_sib_2', category: 'tool_permission', title: '未决阻塞审批', status: 'pending' },
      ]);

      // failed session -> session_inactive cascade settles task to failed while preserving mcp_ proposal
      broadcasts.length = 0;
      await expect(svc.decide('apr_http_failed_remote', 'allow_once', undefined, 'owner')).rejects.toMatchObject({
        httpStatus: 409,
        code: 'session_inactive',
      });
      const [httpFailedAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_failed_remote'));
      const [httpFailedOpt] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_failed_opt'));
      const [httpFailedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_http_failed_remote'));
      expect(httpFailedAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已结束）' });
      expect(httpFailedOpt?.status).toBe('pending');
      expect(httpFailedTask?.status).toBe('failed');
      expect(broadcasts).toMatchObject([
        {
          type: 'approval.updated',
          payload: {
            approvalId: 'apr_http_failed_remote',
            sessionId: 'ses_http_failed_remote',
            status: 'denied',
            decisionNote: '已失效（宿主机会话已结束）',
          },
        },
        { type: 'task.updated', payload: { taskId: 'task_http_failed_remote', status: 'failed' } },
      ]);

      // waiting_approval session with endedAt set -> session_inactive cascade settles task to review
      broadcasts.length = 0;
      await expect(svc.decide('apr_http_ended_remote', 'allow_once', undefined, 'owner')).rejects.toMatchObject({
        httpStatus: 409,
        code: 'session_inactive',
      });
      const [httpEndedAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_ended_remote'));
      const [httpEndedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_http_ended_remote'));
      expect(httpEndedAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已结束）' });
      expect(httpEndedTask?.status).toBe('review');
      expect(broadcasts).toMatchObject([
        {
          type: 'approval.updated',
          payload: {
            approvalId: 'apr_http_ended_remote',
            sessionId: 'ses_http_ended_remote',
            status: 'denied',
            decisionNote: '已失效（宿主机会话已结束）',
          },
        },
        { type: 'task.updated', payload: { taskId: 'task_http_ended_remote', status: 'review' } },
      ]);

      // Active idle session (not ended) on 409 remote_resolved -> approval denied in remote note & task -> review
      broadcasts.length = 0;
      await expect(svc.decide('apr_http_idle_remote', 'allow_once', undefined, 'owner')).rejects.toMatchObject({
        httpStatus: 409,
        code: 'approval_not_pending',
      });
      const [httpIdleAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_idle_remote'));
      const [httpIdleTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_http_idle_remote'));
      expect(httpIdleAp).toMatchObject({ status: 'denied', decisionNote: '已在远端/桌面端处理' });
      expect(httpIdleTask?.status).toBe('review');
      expect(broadcasts).toMatchObject([
        {
          type: 'approval.updated',
          payload: {
            approvalId: 'apr_http_idle_remote',
            sessionId: 'ses_http_idle_remote',
            status: 'denied',
            decisionNote: '已在远端/桌面端处理',
          },
        },
        { type: 'task.updated', payload: { taskId: 'task_http_idle_remote', status: 'review' } },
      ]);

      // Active waiting_approval session with only mcp_ optimization_review pending -> task recovers to running
      broadcasts.length = 0;
      await expect(svc.decide('apr_http_wait_opt_remote', 'allow_once', undefined, 'owner')).rejects.toMatchObject({
        httpStatus: 409,
        code: 'approval_not_pending',
      });
      const [httpWaitOptAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_wait_opt_remote'));
      const [httpWaitOptProp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_wait_opt_proposal'));
      const [httpWaitOptTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_http_wait_opt_remote'));
      expect(httpWaitOptAp?.status).toBe('denied');
      expect(httpWaitOptProp?.status).toBe('pending');
      expect(httpWaitOptTask?.status).toBe('running');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_http_wait_opt_remote', sessionId: 'ses_http_wait_opt_remote' } },
        { type: 'task.updated', payload: { taskId: 'task_http_wait_opt_remote', status: 'running' } },
      ]);

      // Sibling blocking CLI approval still pending -> task stays waiting_approval and no task.updated broadcast
      broadcasts.length = 0;
      await expect(svc.decide('apr_http_wait_sib_1', 'allow_once', undefined, 'owner')).rejects.toMatchObject({
        httpStatus: 409,
        code: 'approval_not_pending',
      });
      const [httpSibAp1] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_wait_sib_1'));
      const [httpSibAp2] = await db.select().from(approvals).where(eq(approvals.id, 'apr_http_wait_sib_2'));
      const [httpSibTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_http_wait_sib_remote'));
      expect(httpSibAp1?.status).toBe('denied');
      expect(httpSibAp2?.status).toBe('pending');
      expect(httpSibTask?.status).toBe('waiting_approval');
      expect(broadcasts).toMatchObject([
        { type: 'approval.updated', payload: { approvalId: 'apr_http_wait_sib_1', sessionId: 'ses_http_wait_sib_remote' } },
      ]);
    } finally {
      await dbHandle.close();
    }
  });

  it('holds task in waiting_approval while session.approve RPC is in-flight, rolls back 502 RPC errors, and cascades 409 session_inactive across sibling CLI approvals', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_inflight',
        name: 'Inflight Guard Host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.25',
        tokenHash: 'hash_inflight',
        online: true,
      });
      await db.insert(projects).values({
        id: 'proj_inflight',
        hostId: 'host_inflight',
        name: 'Proj Inflight',
        repoPath: '/tmp/proj-inflight',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values([
        {
          id: 'task_inflight_stream',
          projectId: 'proj_inflight',
          hostId: 'host_inflight',
          title: 'Streaming Gate Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_sib_cascade',
          projectId: 'proj_inflight',
          hostId: 'host_inflight',
          title: 'Sibling Cascade Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
      ]);
      await db.insert(sessions).values([
        {
          id: 'ses_inflight_1',
          taskId: 'task_inflight_stream',
          hostId: 'host_inflight',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
        {
          id: 'ses_sib_dead',
          taskId: 'task_sib_cascade',
          hostId: 'host_inflight',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
      ]);
      await db.insert(approvals).values([
        {
          id: 'apr_inflight_1',
          taskId: 'task_inflight_stream',
          sessionId: 'ses_inflight_1',
          hostId: 'host_inflight',
          harness: 'codex',
          rpcRequestId: 'rpc_inflight_1',
          category: 'tool_permission',
          title: '构建生产产物',
          status: 'pending',
        },
        {
          id: 'apr_inflight_2',
          taskId: 'task_inflight_stream',
          sessionId: 'ses_inflight_1',
          hostId: 'host_inflight',
          harness: 'codex',
          rpcRequestId: 'rpc_inflight_2',
          category: 'tool_permission',
          title: '第二项审批',
          status: 'pending',
        },
        {
          id: 'apr_sib_cli_a',
          taskId: 'task_sib_cascade',
          sessionId: 'ses_sib_dead',
          hostId: 'host_inflight',
          harness: 'codex',
          rpcRequestId: 'rpc_sib_cli_a',
          category: 'tool_permission',
          title: '死亡会话主审批',
          status: 'pending',
        },
        {
          id: 'apr_sib_cli_b',
          taskId: 'task_sib_cascade',
          sessionId: 'ses_sib_dead',
          hostId: 'host_inflight',
          harness: 'codex',
          rpcRequestId: 'rpc_sib_cli_b',
          category: 'user_question',
          title: '同会话伴生提问',
          status: 'pending',
        },
        {
          id: 'apr_sib_mcp_keep',
          taskId: 'task_sib_cascade',
          sessionId: 'ses_sib_dead',
          hostId: 'host_inflight',
          harness: 'codex',
          rpcRequestId: 'mcp_sib_keep',
          category: 'optimization_review',
          title: '云端无状态审查卡',
          status: 'pending',
        },
      ]);

      let mode: '502' | 'deferred_ok' | 'dead_session' = '502';
      let resolveHostRpc!: () => void;
      let notifyRpcEntered!: () => void;
      const rpcEnteredPromise = new Promise<void>((resolve) => {
        notifyRpcEntered = resolve;
      });
      const broadcasts: WSFrame[] = [];

      const fakeHub = {
        onHostEvent() {},
        isHostOnline() {
          return true;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost(_hostId: string, frame: WSFrame) {
          if ((frame.payload as { rpcRequestId: string }).rpcRequestId === 'rpc_inflight_2') {
            return { ok: true };
          }
          if (mode === '502') {
            throw new Error('unexpected codec write error on host pipe');
          }
          if (mode === 'dead_session') {
            throw new Error('subprocess exited with code 137');
          }
          notifyRpcEntered();
          await new Promise<void>((resolve) => {
            resolveHostRpc = resolve;
          });
          return { ok: true };
        },
      } as unknown as HostHub;

      const svc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { user: { id: 'u1', username: 'owner' } } as never);
        await next();
      });
      app.route('/api/approvals', createApprovalRoutes(db, svc));

      // 1. Generic 502 RPC failure rolls back pending without broadcasting
      const r502 = await app.request('/api/approvals/apr_inflight_1/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      expect(r502.status).toBe(502);
      const body502 = (await r502.json()) as { code?: string };
      expect(body502.code).toBe('host_rpc_failed');
      const [after502Ap] = await db.select().from(approvals).where(eq(approvals.id, 'apr_inflight_1'));
      expect(after502Ap?.status).toBe('pending');
      expect(broadcasts).toHaveLength(0);

      // 2. Streaming gate: while session.approve RPC is awaiting host ack, task MUST remain waiting_approval
      mode = 'deferred_ok';
      const decidePromise = svc.decide('apr_inflight_1', 'allow_once', '确认构建', 'owner');
      await rpcEnteredPromise;

      const list = await app.request('/api/approvals?status=pending');
      const { items } = (await list.json()) as { items: Array<typeof approvals.$inferSelect> };
      expect(items.find((item) => item.id === 'apr_inflight_1')).toMatchObject({
        status: 'pending', decisionNote: null, resolvedAt: null,
      });
      await expect(svc.decide('apr_inflight_1', 'deny', undefined, 'owner')).rejects.toMatchObject({
        httpStatus: 409, code: 'approval_in_flight',
      });
      expect(broadcasts).toHaveLength(0);

      // The second RPC finishes first. The first approval must still block the task.
      await svc.decide('apr_inflight_2', 'deny', undefined, 'owner');
      const [midTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_inflight_stream'));
      expect(midTask?.status).toBe('waiting_approval');
      expect(broadcasts.some((f) => f.type === 'task.updated')).toBe(false);
      expect(broadcasts.filter((f) => f.type === 'approval.updated')).toMatchObject([
        { payload: { approvalId: 'apr_inflight_2', status: 'denied' } },
      ]);

      resolveHostRpc();
      await decidePromise;

      const [doneTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_inflight_stream'));
      expect(doneTask?.status).toBe('running');
      expect(
        broadcasts.some(
          (f) =>
            f.type === 'task.updated' &&
            (f.payload as { taskId?: string; status?: string })?.taskId === 'task_inflight_stream' &&
            (f.payload as { status?: string })?.status === 'running',
        ),
      ).toBe(true);

      // 3. 409 session_inactive cascades invalidation to sibling non-mcp_ CLI approvals on the dead session
      broadcasts.length = 0;
      mode = 'dead_session';
      let confirmCustom!: () => void;
      const customEntered = new Promise<void>((entered) => {
        svc.onCustomApprovalDecided(async ({ approval }) => {
          if (approval.id !== 'apr_sib_cli_b') return false;
          entered();
          await new Promise<void>((resolve) => { confirmCustom = resolve; });
          return true;
        });
      });
      const customDecision = svc.decide('apr_sib_cli_b', 'allow_once', undefined, 'owner');
      await customEntered;
      const [duringCustom] = await db.select().from(approvals).where(eq(approvals.id, 'apr_sib_cli_b'));
      expect(duringCustom?.status).toBe('pending');
      const r409Dead = await app.request('/api/approvals/apr_sib_cli_a/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      expect(r409Dead.status).toBe(409);
      confirmCustom();
      await expect(customDecision).rejects.toMatchObject({ httpStatus: 409, code: 'session_inactive' });

      const [sibA] = await db.select().from(approvals).where(eq(approvals.id, 'apr_sib_cli_a'));
      const [sibB] = await db.select().from(approvals).where(eq(approvals.id, 'apr_sib_cli_b'));
      const [sibMcp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_sib_mcp_keep'));
      const [sibTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_sib_cascade'));
      expect(sibA).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已结束）' });
      expect(sibB).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已结束）' });
      expect(sibMcp?.status).toBe('pending');
      expect(sibTask?.status).toBe('review');
      expect(
        broadcasts.filter((f) => f.type === 'approval.updated').map((f) => (f.payload as { approvalId?: string }).approvalId).sort(),
      ).toEqual(['apr_sib_cli_a', 'apr_sib_cli_b']);
    } finally {
      await dbHandle.close();
    }
  });

  it('repairs waiting tasks after duplicate primary cleanup only when the last blocking approval expires', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hostId = 'host_dedup';
    const broadcasts: WSFrame[] = [];
    const hub = {
      onHostEvent() {},
      onHostOnline() {},
      onHostOffline() {},
      isHostOnline: () => true,
      hasHostCapability: () => true,
      async requestHost() { return { ok: true }; },
      broadcastToClients(frame: WSFrame) { broadcasts.push(frame); },
    } as unknown as HostHub;
    const svc = new SessionService(db, hub);
    try {
      await db.insert(hosts).values({
        id: hostId, name: 'Dedup Host', os: 'windows', arch: 'amd64', version: '0.4.25',
        tokenHash: 'hash_dedup', online: true,
      });
      await db.insert(projects).values({
        id: 'proj_dedup', hostId, name: 'Dedup', repoPath: '/repo/dedup', defaultBranch: 'main',
      });
      for (const taskId of ['last', 'cli', 'mcp']) {
        const session = { taskId, hostId, harness: 'codex', model: 'gpt-5.4', status: 'running' };
        await db.insert(tasks).values({
          id: taskId, projectId: 'proj_dedup', hostId, title: taskId, harness: 'codex',
          model: 'gpt-5.4', status: 'waiting_approval',
        });
        await db.insert(sessions).values([
          { ...session, id: `old_${taskId}`, startedAt: new Date(1000) },
          { ...session, id: `live_${taskId}`, startedAt: new Date(2000) },
        ]);
        const pending = { taskId, hostId, harness: 'codex', title: taskId, status: 'pending' };
        await db.insert(approvals).values({
          ...pending, id: `old_${taskId}`, sessionId: `old_${taskId}`,
          rpcRequestId: `rpc_old_${taskId}`, category: 'tool_permission',
        });
        if (taskId !== 'last') {
          const isMcp = taskId === 'mcp';
          await db.insert(approvals).values({
            ...pending, id: `gate_${taskId}`, sessionId: isMcp ? 'old_mcp' : 'live_cli',
            rpcRequestId: isMcp ? 'mcp_gate' : 'rpc_live_cli',
            category: isMcp ? 'ask_human' : 'tool_permission',
          });
        }
      }

      expect(await svc.reconcileLiveHostSessions(hostId)).toMatchObject({ dedupedRunning: 3, repairedTasks: 1 });
      for (const taskId of ['last', 'cli', 'mcp']) {
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        expect(task?.status).toBe(taskId === 'last' ? 'running' : 'waiting_approval');
        const [old] = await db.select().from(approvals).where(eq(approvals.id, `old_${taskId}`));
        expect(old).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已结束）' });
        if (taskId !== 'last') {
          const [gate] = await db.select().from(approvals).where(eq(approvals.id, `gate_${taskId}`));
          expect(gate?.status).toBe('pending');
        }
      }
      expect(broadcasts.filter((frame) => frame.type === 'task.updated')).toMatchObject([
        { payload: { taskId: 'last', status: 'running' } },
      ]);
    } finally {
      svc.stop();
      await dbHandle.close();
    }
  });

  it('deterministically governs 60s offline grace cancellation, expiry, startup orphan sweep, and immediate token_revoked invalidation under Fake Timers', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;

    let svc: SessionService | null = null;
    try {
      await db.insert(hosts).values([
        {
          id: 'host_ft_grace',
          name: 'FakeTimer Grace Host',
          os: 'windows',
          arch: 'amd64',
          version: '0.4.25',
          tokenHash: 'hash_ft_1',
          online: true,
        },
        {
          id: 'host_ft_startup_cli',
          name: 'FakeTimer Startup CLI Host',
          os: 'linux',
          arch: 'x64',
          version: '0.4.25',
          tokenHash: 'hash_ft_2',
          online: false,
        },
        {
          id: 'host_ft_startup_mcp',
          name: 'FakeTimer Startup MCP Host',
          os: 'linux',
          arch: 'x64',
          version: '0.4.25',
          tokenHash: 'hash_ft_3',
          online: false,
        },
      ]);
      await db.insert(projects).values([
        { id: 'prj_ft_1', hostId: 'host_ft_grace', name: 'ft1', repoPath: '/repo/ft1', defaultBranch: 'main' },
        { id: 'prj_ft_2', hostId: 'host_ft_startup_cli', name: 'ft2', repoPath: '/repo/ft2', defaultBranch: 'main' },
        { id: 'prj_ft_3', hostId: 'host_ft_startup_mcp', name: 'ft3', repoPath: '/repo/ft3', defaultBranch: 'main' },
      ]);
      await db.insert(tasks).values([
        {
          id: 'task_ft_cli',
          projectId: 'prj_ft_1',
          hostId: 'host_ft_grace',
          title: 'Grace CLI Approval Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_ft_mcp',
          projectId: 'prj_ft_1',
          hostId: 'host_ft_grace',
          title: 'Grace MCP Gate Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_ft_startup_cli',
          projectId: 'prj_ft_2',
          hostId: 'host_ft_startup_cli',
          title: 'Startup Orphan CLI Approval Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_ft_startup_mcp',
          projectId: 'prj_ft_3',
          hostId: 'host_ft_startup_mcp',
          title: 'Startup MCP Only Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
      ]);
      // Keep the pending session older than the simulated disconnect, even after the fixture date.
      const disconnectAt = new Date('2026-12-25T10:00:00.000Z');
      await db.insert(sessions).values({
        id: 'ses_ft_cli',
        taskId: 'task_ft_cli',
        hostId: 'host_ft_grace',
        harness: 'codex',
        model: 'gpt-5.4',
        status: 'running',
        startedAt: new Date(disconnectAt.getTime() - 60_000),
      });
      await db.insert(approvals).values([
        {
          id: 'apr_ft_cli_1',
          taskId: 'task_ft_cli',
          sessionId: 'ses_ft_cli',
          hostId: 'host_ft_grace',
          harness: 'codex',
          rpcRequestId: 'rpc_ft_cli_1',
          category: 'tool_permission',
          title: '假时钟断连审批',
          status: 'pending',
        },
        {
          id: 'apr_ft_mcp_1',
          taskId: 'task_ft_mcp',
          sessionId: 'mcp_task_ft_mcp',
          hostId: 'host_ft_grace',
          harness: 'codex',
          rpcRequestId: 'mcp_ft_ask_1',
          category: 'ask_human',
          title: '假时钟人工门禁',
          status: 'pending',
        },
        {
          id: 'apr_ft_startup_cli',
          taskId: 'task_ft_startup_cli',
          sessionId: 'ses_missing_on_startup',
          hostId: 'host_ft_startup_cli',
          harness: 'codex',
          rpcRequestId: 'rpc_ft_startup_cli',
          category: 'user_question',
          title: '冷启动离线遗留提问',
          status: 'pending',
        },
        {
          id: 'apr_ft_startup_mcp',
          taskId: 'task_ft_startup_mcp',
          sessionId: 'mcp_startup',
          hostId: 'host_ft_startup_mcp',
          harness: 'codex',
          rpcRequestId: 'mcp_ft_startup_keep',
          category: 'ask_human',
          title: '冷启动保留人工门禁',
          status: 'pending',
        },
      ]);

      const onlineHosts = new Set<string>(['host_ft_grace']);
      let onOnlineCb: ((hostId: string, meta?: { processRestarted?: boolean }) => void) | null = null;
      let onOfflineCb: ((hostId: string, meta: { reason: string }) => void) | null = null;
      const broadcasts: WSFrame[] = [];

      const fakeHub = {
        onHostEvent() {},
        onHostOnline(fn: (hostId: string, meta?: { processRestarted?: boolean }) => void) {
          onOnlineCb = fn;
        },
        onHostOffline(fn: (hostId: string, meta: { reason: string }) => void) {
          onOfflineCb = fn;
        },
        isHostOnline(hid: string) {
          return onlineHosts.has(hid);
        },
        hasHostCapability() {
          return true;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost() {
          return { ok: true };
        },
      } as unknown as HostHub;

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      vi.setSystemTime(disconnectAt);

      svc = new SessionService(db, fakeHub, { offlineTaskGraceMs: 60_000 });
      // Let the real timer callbacks finish their milestone writes before inspecting or closing PGlite.
      const reconcile = vi.spyOn(svc, 'reconcileOfflineHostTasks');

      // 1. Disconnect host_ft_grace -> advance 59_999ms (1ms shy of 60s grace) -> reconnect without restart
      onlineHosts.delete('host_ft_grace');
      onOfflineCb!('host_ft_grace', { reason: 'ws_closed' });

      await vi.advanceTimersByTimeAsync(59_999);
      let [cliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_cli_1'));
      let [cliTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_cli'));
      expect(cliAp?.status).toBe('pending');
      expect(cliTask?.status).toBe('waiting_approval');

      // Reconnect within grace window cancels timer; advancing another 60s must NOT expire approval
      onlineHosts.add('host_ft_grace');
      onOnlineCb!('host_ft_grace', { processRestarted: false });
      await vi.advanceTimersByTimeAsync(60_000);
      [cliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_cli_1'));
      [cliTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_cli'));
      expect(cliAp?.status).toBe('pending');
      expect(cliTask?.status).toBe('waiting_approval');

      // 2. Also arm startup offline reconciliation + disconnect host_ft_grace past the full 60_000ms grace boundary
      await svc.scheduleStartupOfflineReconcile();
      onlineHosts.delete('host_ft_grace');
      onOfflineCb!('host_ft_grace', { reason: 'ping_timeout' });

      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.all(reconcile.mock.results.map((result) => result.value));
      [cliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_cli_1'));
      [cliTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_cli'));
      expect(cliAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机中断）' });
      expect(cliTask?.status).toBe('review');

      const [startupCliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_startup_cli'));
      const [startupCliTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_startup_cli'));
      expect(startupCliAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机中断）' });
      expect(startupCliTask?.status).toBe('review');

      const milestoneRows = await db.select().from(hostEvents).where(eq(hostEvents.taskId, 'task_ft_cli'));
      expect(
        milestoneRows.some((r) => (r.payloadJson as { kind?: string } | null)?.kind === 'host_interrupted'),
      ).toBe(true);

      // Both stateless mcp_ human gates remain strictly pending + waiting_approval
      const [mcpAp1] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_mcp_1'));
      const [mcpTask1] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_mcp'));
      const [mcpAp2] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_startup_mcp'));
      const [mcpTask2] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_startup_mcp'));
      expect(mcpAp1?.status).toBe('pending');
      expect(mcpTask1?.status).toBe('waiting_approval');
      expect(mcpAp2?.status).toBe('pending');
      expect(mcpTask2?.status).toBe('waiting_approval');

      // 3. token_revoked bypasses 60s grace and expires pending CLI approvals immediately at t+0ms
      onlineHosts.add('host_ft_grace');
      await db.insert(tasks).values({
        id: 'task_ft_revoked',
        projectId: 'prj_ft_1',
        hostId: 'host_ft_grace',
        title: 'Revoked Token Waiting Task',
        status: 'waiting_approval',
        harness: 'codex',
        model: 'gpt-5.4',
      });
      await db.insert(approvals).values({
        id: 'apr_ft_revoked_1',
        taskId: 'task_ft_revoked',
        sessionId: 'ses_ft_revoked_1',
        hostId: 'host_ft_grace',
        harness: 'codex',
        rpcRequestId: 'rpc_ft_revoked_1',
        category: 'tool_permission',
        title: '吊销令牌前待审批命令',
        status: 'pending',
      });
      onlineHosts.delete('host_ft_grace');
      onOfflineCb!('host_ft_grace', { reason: 'token_revoked' });

      await Promise.all(reconcile.mock.results.map((result) => result.value));
      const [revokedAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_ft_revoked_1'));
      const [revokedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_ft_revoked'));
      expect(revokedAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机中断）' });
      expect(revokedTask?.status).toBe('review');
    } finally {
      svc?.stop();
      vi.useRealTimers();
      await dbHandle.close();
    }
  });

  it('redacts isSecret answers end-to-end across audit_logs and GET /api/approvals, preserves pending approvals on non-terminal willRetry rate_limit, and expires non-mcp_ approvals on terminal error & quota exhaustion', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    let sessionSvc: SessionService | null = null;
    try {
      await db.insert(hosts).values({
        id: 'host_e2e_sec_quota',
        name: 'Secret & Quota Boundary Host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.25',
        tokenHash: 'hash_sec_quota',
        online: true,
      });
      await db.insert(projects).values({
        id: 'prj_sec_quota',
        hostId: 'host_e2e_sec_quota',
        name: 'sec-quota',
        repoPath: '/repo/sec-quota',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values([
        {
          id: 'task_sec_http',
          projectId: 'prj_sec_quota',
          hostId: 'host_e2e_sec_quota',
          title: 'Secret Redaction HTTP & Audit Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_quota_term',
          projectId: 'prj_sec_quota',
          hostId: 'host_e2e_sec_quota',
          title: 'Quota Exhausted Approval Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_err_term',
          projectId: 'prj_sec_quota',
          hostId: 'host_e2e_sec_quota',
          title: 'Terminal Error Approval Task',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
      ]);
      await db.insert(sessions).values([
        {
          id: 'ses_sec_http',
          taskId: 'task_sec_http',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
        {
          id: 'ses_quota_term',
          taskId: 'task_quota_term',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
        {
          id: 'ses_err_term',
          taskId: 'task_err_term',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
      ]);

      const hostEventListeners: Array<(hostId: string, env: SequencedEventEnvelope) => Promise<void> | void> = [];
      const sentToHost: WSFrame[] = [];
      const broadcasts: WSFrame[] = [];
      const fakeHub = {
        onHostEvent(fn: (hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) {
          hostEventListeners.push(fn);
        },
        onHostOnline() {},
        onHostOffline() {},
        isHostOnline() {
          return true;
        },
        hasHostCapability() {
          return false;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost(_hostId: string, frame: WSFrame) {
          sentToHost.push(frame);
          if (sentToHost.length === 1) throw new Error('synthetic echo ' + JSON.stringify(frame.payload));
          return { ok: true };
        },
      } as unknown as HostHub;

      const emitHostEvent = async (env: SequencedEventEnvelope) => {
        for (const fn of hostEventListeners) {
          await fn('host_e2e_sec_quota', env);
        }
      };

      const approvalSvc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);
      sessionSvc = new SessionService(db, fakeHub);

      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { user: { id: 'u1', username: 'owner' } } as never);
        await next();
      });
      app.route('/api/approvals', createApprovalRoutes(db, approvalSvc));

      await db.insert(approvals).values([
        {
          id: 'apr_sec_http_1',
          taskId: 'task_sec_http',
          sessionId: 'ses_sec_http',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          rpcRequestId: 'rpc_sec_http_1',
          category: 'user_question',
          title: '输入生产签名私钥',
          rawInputJson: {
            questions: [
              { id: 'q_priv', header: '私钥', question: '请输入私钥', password: true, options: [] },
            ],
          },
          status: 'pending',
        },
        {
          id: 'apr_quota_cli_1',
          taskId: 'task_quota_term',
          sessionId: 'ses_quota_term',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          rpcRequestId: 'rpc_quota_cli_1',
          category: 'tool_permission',
          title: '配额耗尽待审批命令',
          status: 'pending',
        },
        {
          id: 'apr_quota_mcp_keep',
          taskId: 'task_quota_term',
          sessionId: 'ses_quota_term',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          rpcRequestId: 'mcp_quota_keep_1',
          category: 'optimization_review',
          title: '配额耗尽保护无状态门禁',
          status: 'pending',
        },
        {
          id: 'apr_err_cli_1',
          taskId: 'task_err_term',
          sessionId: 'ses_err_term',
          hostId: 'host_e2e_sec_quota',
          harness: 'codex',
          rpcRequestId: 'rpc_err_cli_1',
          category: 'user_question',
          title: '崩溃前待回答提问',
          status: 'pending',
        },
      ]);

      // 1. End-to-end secret redaction across Host RPC (plaintext) vs DB, Audit Log, WS & GET /api/approvals (••••••)
      const secretPlain = 'synthetic-answer-http-44';
      const structuredNote = JSON.stringify({
        answers: { 请输入私钥: secretPlain },
        answersById: { q_priv: [secretPlain] },
        answersByIndex: [{ index: 0, id: 'q_priv', header: '私钥', question: '请输入私钥', answers: [secretPlain] }],
        summary: `- 私钥: ${secretPlain}`,
      });
      const submit = () => app.request('/api/approvals/apr_sec_http_1/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once', note: structuredNote }),
      });
      const failed = await submit();
      expect(failed.status).toBe(502);
      expect(await failed.text()).not.toContain(secretPlain);
      const [pending] = await db.select().from(approvals).where(eq(approvals.id, 'apr_sec_http_1'));
      expect(pending).toMatchObject({ status: 'pending', decisionNote: null, resolvedAt: null });
      expect(await db.select().from(auditLogs).where(eq(auditLogs.targetId, 'apr_sec_http_1'))).toHaveLength(0);
      expect(JSON.stringify(broadcasts)).not.toContain(secretPlain);

      const decideRes = await submit();
      expect(sentToHost).toHaveLength(2);
      expect((sentToHost[1]?.payload as { note?: string })?.note).toBe(structuredNote);
      expect(decideRes.status).toBe(200);
      expect((sentToHost[0]?.payload as { note?: string })?.note).toBe(structuredNote);
      expect(JSON.stringify(await decideRes.json())).not.toContain(secretPlain);
      expect(JSON.stringify(broadcasts)).not.toContain(secretPlain);
      const [stored] = await db.select().from(approvals).where(eq(approvals.id, 'apr_sec_http_1'));
      expect(stored?.decisionNote).toContain('••••••');
      expect(stored?.decisionNote).not.toContain(secretPlain);

      const [auditRow] = await db
        .select()
        .from(auditLogs)
        .where(eq(auditLogs.targetId, 'apr_sec_http_1'));
      expect(auditRow).toBeTruthy();
      expect(JSON.stringify(auditRow?.detailJson)).not.toContain(secretPlain);
      expect(JSON.stringify(auditRow?.detailJson)).toContain('••••••');

      const listRes = await app.request('/api/approvals');
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        items: Array<{ id: string; decisionNote: string | null }>;
      };
      const listedSec = listJson.items.find((it) => it.id === 'apr_sec_http_1');
      expect(listedSec?.decisionNote).toContain('••••••');
      expect(listedSec?.decisionNote).not.toContain(secretPlain);

      // A refresh can encounter an old receipt created before aliases were recognized.
      await db.update(approvals).set({ decisionNote: structuredNote }).where(eq(approvals.id, 'apr_sec_http_1'));
      const replay = await app.request('/api/approvals');
      expect(replay.status).toBe(200);
      expect(JSON.stringify(await replay.json())).not.toContain(secretPlain);
      const duplicate = await submit();
      expect(duplicate.status).toBe(409);
      expect(await duplicate.text()).not.toContain(secretPlain);
      expect(sentToHost).toHaveLength(2);
      await db.update(approvals).set({ decisionNote: stored!.decisionNote }).where(eq(approvals.id, 'apr_sec_http_1'));

      // Rejection notes go through the same projection, including the learning signal.
      const signals: unknown[] = [];
      approvalSvc.setLearningService({
        async ingestLiveOperationSignal(signal: unknown) { signals.push(signal); },
      } as unknown as Parameters<ApprovalService['setLearningService']>[0]);
      await db.insert(approvals).values({
        id: 'apr_denied_44',
        taskId: 'task_sec_http',
        sessionId: 'ses_sec_http',
        hostId: 'host_e2e_sec_quota',
        harness: 'codex',
        rpcRequestId: 'rpc_denied_44',
        category: 'user_question',
        title: '拒绝提问',
        rawInputJson: { input: { questions: [{ id: 'q_priv', question: '同题', secret: true }] } },
        status: 'pending',
      });
      const denied = await app.request('/api/approvals/apr_denied_44/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'deny_with_note', note: secretPlain }),
      });
      expect(denied.status).toBe(200);
      expect(signals).toHaveLength(1);
      const [rejected] = await db.select().from(approvals).where(eq(approvals.id, 'apr_denied_44'));
      expect(rejected).toMatchObject({ status: 'denied', decisionNote: '••••••' });
      await db.update(approvals).set({ decisionNote: secretPlain }).where(eq(approvals.id, 'apr_denied_44'));
      const denyReplay = await app.request('/api/approvals');
      expect(denyReplay.status).toBe(200);
      expect(JSON.stringify(await denyReplay.json())).not.toContain(secretPlain);
      await db.update(approvals).set({ decisionNote: rejected!.decisionNote }).where(eq(approvals.id, 'apr_denied_44'));
      const audit = await db.select().from(auditLogs).where(eq(auditLogs.targetId, 'apr_denied_44'));
      expect(audit).toHaveLength(1);
      expect(JSON.stringify([signals, audit, broadcasts, await denied.json()])).not.toContain(secretPlain);

      await db.insert(approvals).values({
        ...rejected!,
        id: 'apr_skip_44',
        rpcRequestId: 'rpc_skip_44',
        status: 'pending',
        decisionNote: null,
        resolvedAt: null,
      });
      await approvalSvc.decide('apr_skip_44', 'deny', '用户跳过提问', 'owner');
      const [skipped] = await db.select().from(approvals).where(eq(approvals.id, 'apr_skip_44'));
      expect(skipped).toMatchObject({ status: 'denied', decisionNote: '用户跳过提问' });
      expect(JSON.stringify(sentToHost.at(-1)?.payload)).not.toContain(secretPlain);
      expect(JSON.stringify([signals, broadcasts])).not.toContain(secretPlain);

      // 2. Non-terminal rate_limit (willRetry: true) MUST NOT prematurely invalidate pending CLI approval
      await emitHostEvent({
        hostId: 'host_e2e_sec_quota',
        taskId: 'task_quota_term',
        sessionId: 'ses_quota_term',
        seq: 10,
        eventType: 'rate_limit',
        timestamp: new Date().toISOString(),
        payload: {
          willRetry: true,
          message: '429 rate limit, retrying in 2s',
        },
      });
      let [quotaCliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_quota_cli_1'));
      let [quotaTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_quota_term'));
      expect(quotaCliAp?.status).toBe('pending');
      expect(quotaTask?.status).toBe('waiting_approval');

      // 3. Terminal rate_limit (turnFailed: true) synchronously expires non-mcp_ approval & preserves mcp_ sibling
      await emitHostEvent({
        hostId: 'host_e2e_sec_quota',
        taskId: 'task_quota_term',
        sessionId: 'ses_quota_term',
        seq: 11,
        eventType: 'rate_limit',
        timestamp: new Date().toISOString(),
        payload: {
          turnFailed: true,
          message: '429 quota exhausted for billing cycle',
        },
      });
      [quotaCliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_quota_cli_1'));
      const [quotaMcpAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_quota_mcp_keep'));
      [quotaTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_quota_term'));
      expect(quotaCliAp).toMatchObject({
        status: 'denied',
        decisionNote: '已失效（会话配额耗尽已终止）',
      });
      expect(quotaMcpAp?.status).toBe('pending');
      expect(quotaTask?.status).toBe('failed');
      expect(
        broadcasts.some(
          (f) =>
            f.type === 'approval.updated' &&
            (f.payload as { approvalId?: string; note?: string })?.approvalId === 'apr_quota_cli_1' &&
            (f.payload as { note?: string })?.note === '已失效（会话配额耗尽已终止）',
        ),
      ).toBe(true);

      // 4. Terminal error event synchronously expires pending CLI question approval & transitions task to failed
      await emitHostEvent({
        hostId: 'host_e2e_sec_quota',
        taskId: 'task_err_term',
        sessionId: 'ses_err_term',
        seq: 12,
        eventType: 'error',
        timestamp: new Date().toISOString(),
        payload: {
          message: 'fatal: CLI subprocess crashed unexpectedly',
        },
      });
      const [errCliAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_err_cli_1'));
      const [errTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_err_term'));
      expect(errCliAp).toMatchObject({
        status: 'denied',
        decisionNote: '已失效（会话异常终止）',
      });
      expect(errTask?.status).toBe('failed');
    } finally {
      sessionSvc?.stop();
      await dbHandle.close();
    }
  });

  it('never lets a late in-flight RPC success resurrect an ended session while stateless mcp_ approvals stay decidable', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_late_rpc',
        name: 'Late RPC Host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.25',
        tokenHash: 'hash_late_rpc',
        online: true,
      });
      await db.insert(projects).values({
        id: 'proj_late_rpc',
        hostId: 'host_late_rpc',
        name: 'Proj Late RPC',
        repoPath: '/tmp/proj-late-rpc',
        defaultBranch: 'main',
      });
      await db.insert(tasks).values([
        {
          id: 'task_late_rpc',
          projectId: 'proj_late_rpc',
          hostId: 'host_late_rpc',
          title: 'Late RPC After Ended Session',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
        {
          id: 'task_mcp_after_end',
          projectId: 'proj_late_rpc',
          hostId: 'host_late_rpc',
          title: 'Stateless MCP Approval After Session Ended',
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        },
      ]);
      await db.insert(sessions).values([
        {
          id: 'ses_late_rpc',
          taskId: 'task_late_rpc',
          hostId: 'host_late_rpc',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'running',
        },
        {
          id: 'ses_mcp_after_end',
          taskId: 'task_mcp_after_end',
          hostId: 'host_late_rpc',
          harness: 'codex',
          model: 'gpt-5.4',
          status: 'interrupted',
          endedAt: new Date(),
        },
      ]);
      await db.insert(approvals).values([
        {
          id: 'apr_late_rpc_1',
          taskId: 'task_late_rpc',
          sessionId: 'ses_late_rpc',
          hostId: 'host_late_rpc',
          harness: 'codex',
          rpcRequestId: 'rpc_late_1',
          category: 'tool_permission',
          title: '会话终止后才返回的审批',
          status: 'pending',
        },
        {
          id: 'apr_mcp_after_end_1',
          taskId: 'task_mcp_after_end',
          sessionId: 'ses_mcp_after_end',
          hostId: 'host_late_rpc',
          harness: 'codex',
          rpcRequestId: 'mcp_after_end_1',
          category: 'ask_human',
          title: '会话结束后仍可裁决的无状态门禁',
          status: 'pending',
        },
      ]);

      const broadcasts: WSFrame[] = [];
      let rpcEntered!: () => void;
      let resolveRpc!: () => void;
      const entered = new Promise<void>((resolve) => {
        rpcEntered = resolve;
      });
      const rpcGate = new Promise<void>((resolve) => {
        resolveRpc = resolve;
      });
      const fakeHub = {
        onHostEvent() {},
        isHostOnline() {
          return true;
        },
        broadcastToClients(frame: WSFrame) {
          broadcasts.push(frame);
        },
        async requestHost() {
          rpcEntered();
          await rpcGate;
          return { ok: true };
        },
      } as unknown as HostHub;
      const svc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);

      const pendingDecision = svc.decide('apr_late_rpc_1', 'allow_once', '确认构建', 'owner');
      await entered;
      const [duringRpcAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_late_rpc_1'));
      expect(duringRpcAp).toMatchObject({ status: 'pending', decisionNote: null, resolvedAt: null });

      // Session ends while the RPC is still in flight, before any approval sweep runs.
      await db
        .update(sessions)
        .set({ status: 'interrupted', endedAt: new Date() })
        .where(eq(sessions.id, 'ses_late_rpc'));
      resolveRpc();
      await expect(pendingDecision).rejects.toMatchObject({
        httpStatus: 409,
        code: 'session_inactive',
      });

      const [afterLateRpc] = await db.select().from(approvals).where(eq(approvals.id, 'apr_late_rpc_1'));
      expect(afterLateRpc).toMatchObject({
        status: 'denied',
        decisionNote: '已失效（宿主机会话已结束）',
      });
      expect(afterLateRpc?.resolvedAt).toBeTruthy();
      const [lateTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_late_rpc'));
      expect(lateTask?.status).toBe('review');
      expect(
        broadcasts.some(
          (f) =>
            f.type === 'approval.updated' &&
            (f.payload as { approvalId?: string; status?: string })?.approvalId === 'apr_late_rpc_1' &&
            (f.payload as { status?: string })?.status === 'allowed',
        ),
      ).toBe(false);
      expect(
        broadcasts.some(
          (f) =>
            f.type === 'approval.updated' &&
            (f.payload as { approvalId?: string; status?: string })?.approvalId === 'apr_late_rpc_1' &&
            (f.payload as { status?: string })?.status === 'denied',
        ),
      ).toBe(true);
      expect(
        broadcasts.some(
          (f) =>
            f.type === 'task.updated' &&
            (f.payload as { taskId?: string; status?: string })?.taskId === 'task_late_rpc' &&
            (f.payload as { status?: string })?.status === 'review',
        ),
      ).toBe(true);

      // A stateless mcp_ approval on an already-ended session remains decidable and is never expired.
      const mcpResult = await svc.decide('apr_mcp_after_end_1', 'deny', '不执行该操作', 'owner');
      expect(mcpResult).toMatchObject({ ok: true, id: 'apr_mcp_after_end_1', status: 'denied' });
      const [mcpAp] = await db.select().from(approvals).where(eq(approvals.id, 'apr_mcp_after_end_1'));
      expect(mcpAp).toMatchObject({ status: 'denied', decisionNote: '不执行该操作' });
      const [mcpTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_mcp_after_end'));
      expect(mcpTask?.status).toBe('running');
    } finally {
      await dbHandle.close();
    }
  });

  it('expires non-mcp_ pending approvals and settles waiting tasks across release/destroy paths while preserving mcp_ gates', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hostId = 'host_release_cleanup';
    let hostOnline = true;
    let idleReleaseSessionIds: string[] = [];
    const broadcastToClients = vi.fn();
    const requestHost = vi.fn(async (_hostId: string, frame: WSFrame) => {
      if ((frame.payload as { idleOnly?: boolean })?.idleOnly) {
        return {
          released: true,
          releasedCount: idleReleaseSessionIds.length,
          releasedSessionIds: idleReleaseSessionIds,
          skippedBusyCount: 0,
        };
      }
      return { ok: true };
    });
    const fakeHub = {
      onHostEvent() {},
      onHostOnline() {},
      onHostOffline() {},
      isHostOnline() {
        return hostOnline;
      },
      hasHostCapability() {
        return true;
      },
      broadcastToClients,
      requestHost,
    } as unknown as HostHub;
    const svc = new SessionService(db, fakeHub);
    try {
      await db.insert(hosts).values({
        id: hostId,
        name: 'Release Cleanup Host',
        os: 'linux',
        arch: 'x64',
        version: '0.4.25',
        tokenHash: 'hash_release_cleanup',
        online: true,
        metricsJson: { activeSessions: 4 },
      });
      await db.insert(projects).values({
        id: 'proj_release_cleanup',
        hostId,
        name: 'Proj Release Cleanup',
        repoPath: '/tmp/proj-release-cleanup',
        defaultBranch: 'main',
      });

      const seedTask = async (opts: {
        taskId: string;
        sessionId: string;
        sessionStatus: string;
        endedAt?: Date;
        rpcId: string;
        withMcp: boolean;
      }) => {
        await db.insert(tasks).values({
          id: opts.taskId,
          projectId: 'proj_release_cleanup',
          hostId,
          title: opts.taskId,
          status: 'waiting_approval',
          harness: 'codex',
          model: 'gpt-5.4',
        });
        await db.insert(sessions).values({
          id: opts.sessionId,
          taskId: opts.taskId,
          hostId,
          harness: 'codex',
          model: 'gpt-5.4',
          status: opts.sessionStatus,
          endedAt: opts.endedAt,
        });
        await db.insert(approvals).values({
          id: `${opts.taskId}_cli`,
          taskId: opts.taskId,
          sessionId: opts.sessionId,
          hostId,
          harness: 'codex',
          rpcRequestId: opts.rpcId,
          category: 'tool_permission',
          title: `${opts.taskId} CLI`,
          status: 'pending',
        });
        if (opts.withMcp) {
          await db.insert(approvals).values({
            id: `${opts.taskId}_mcp`,
            taskId: opts.taskId,
            sessionId: opts.sessionId,
            hostId,
            harness: 'codex',
            rpcRequestId: `mcp_${opts.taskId}`,
            category: 'ask_human',
            title: `${opts.taskId} MCP`,
            status: 'pending',
          });
        }
      };

      // 1. releaseTaskSession while host is offline (non-user-initiated destroy path)
      await seedTask({
        taskId: 'task_rel_offline_cli',
        sessionId: 'ses_rel_offline_cli',
        sessionStatus: 'waiting_approval',
        rpcId: 'rpc_rel_offline_cli',
        withMcp: false,
      });
      await seedTask({
        taskId: 'task_rel_offline_mcp',
        sessionId: 'ses_rel_offline_mcp',
        sessionStatus: 'waiting_approval',
        rpcId: 'rpc_rel_offline_mcp',
        withMcp: true,
      });
      hostOnline = false;
      const [taskOffCli] = await db.select().from(tasks).where(eq(tasks.id, 'task_rel_offline_cli'));
      const [taskOffMcp] = await db.select().from(tasks).where(eq(tasks.id, 'task_rel_offline_mcp'));
      await svc.releaseTaskSession(taskOffCli!, 'owner', 'task_finished');
      await svc.releaseTaskSession(taskOffMcp!, 'owner', 'task_finished');

      for (const [taskId, sessionId, expectedTaskStatus] of [
        ['task_rel_offline_cli', 'ses_rel_offline_cli', 'review'],
        ['task_rel_offline_mcp', 'ses_rel_offline_mcp', 'waiting_approval'],
      ] as const) {
        const [ses] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
        expect(ses?.status).toBe('released');
        expect(ses?.endedAt).toBeTruthy();
        const [cliAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_cli`));
        expect(cliAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已释放）' });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        expect(task?.status).toBe(expectedTaskStatus);
        if (taskId === 'task_rel_offline_mcp') {
          const [mcpAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_mcp`));
          expect(mcpAp?.status).toBe('pending');
        }
      }

      // 2. Releasing an already-released session still sweeps orphaned non-mcp_ approvals
      await db.insert(approvals).values({
        id: 'task_rel_offline_cli_stale',
        taskId: 'task_rel_offline_cli',
        sessionId: 'ses_rel_offline_cli',
        hostId,
        harness: 'codex',
        rpcRequestId: 'rpc_rel_offline_cli_stale',
        category: 'tool_permission',
        title: 'stale pending',
        status: 'pending',
      });
      await db
        .update(tasks)
        .set({ status: 'waiting_approval' })
        .where(eq(tasks.id, 'task_rel_offline_cli'));
      await svc.releaseTaskSession(taskOffCli!, 'owner', 'user_requested');
      const [staleCliAp] = await db
        .select()
        .from(approvals)
        .where(eq(approvals.id, 'task_rel_offline_cli_stale'));
      expect(staleCliAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已释放）' });
      const [relCliTaskAfter] = await db.select().from(tasks).where(eq(tasks.id, 'task_rel_offline_cli'));
      expect(relCliTaskAfter?.status).toBe('review');

      // 3. closeAllSessionsForTask sweeps non-mcp_ approvals and respects remaining mcp_ gates
      await seedTask({
        taskId: 'task_close_cli',
        sessionId: 'ses_close_cli',
        sessionStatus: 'running',
        rpcId: 'rpc_close_cli',
        withMcp: false,
      });
      await seedTask({
        taskId: 'task_close_mcp',
        sessionId: 'ses_close_mcp',
        sessionStatus: 'running',
        rpcId: 'rpc_close_mcp',
        withMcp: true,
      });
      hostOnline = true;
      expect(await svc.closeAllSessionsForTask('task_close_cli', hostId, 'task_finished')).toBe(1);
      expect(await svc.closeAllSessionsForTask('task_close_mcp', hostId, 'task_finished')).toBe(1);
      expect(requestHost).toHaveBeenCalledTimes(2);
      for (const [taskId, sessionId, expectedTaskStatus] of [
        ['task_close_cli', 'ses_close_cli', 'review'],
        ['task_close_mcp', 'ses_close_mcp', 'waiting_approval'],
      ] as const) {
        const [ses] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
        expect(ses?.status).toBe('interrupted');
        expect(ses?.endedAt).toBeTruthy();
        const [cliAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_cli`));
        expect(cliAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已释放）' });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        expect(task?.status).toBe(expectedTaskStatus);
        if (taskId === 'task_close_mcp') {
          const [mcpAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_mcp`));
          expect(mcpAp?.status).toBe('pending');
        }
      }

      // 4. closeAllSessionsForTask also sweeps stale approvals when all sessions have ended.
      const endedAt = new Date('2026-01-01T00:00:00Z');
      requestHost.mockClear();
      for (const [taskId, withMcp, expectedTaskStatus] of [
        ['task_close_ended_cli', false, 'review'],
        ['task_close_ended_mcp', true, 'waiting_approval'],
      ] as const) {
        const sessionId = `ses_${taskId}`;
        await seedTask({
          taskId,
          sessionId,
          sessionStatus: 'released',
          endedAt,
          rpcId: `rpc_${taskId}`,
          withMcp,
        });

        broadcastToClients.mockClear();
        expect(await svc.closeAllSessionsForTask(taskId, hostId)).toBe(0);
        const [cliAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_cli`));
        expect(cliAp).toMatchObject({
          status: 'denied',
          decisionNote: '已失效（宿主机会话已释放）',
          resolvedAt: expect.any(Date),
        });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        expect(task?.status).toBe(expectedTaskStatus);
        if (withMcp) {
          const [mcpAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_mcp`));
          expect(mcpAp).toMatchObject({ status: 'pending', resolvedAt: null });
        }
        const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
        expect(session).toMatchObject({ status: 'released', endedAt });

        expect(broadcastToClients).toHaveBeenCalledTimes(withMcp ? 1 : 2);
        broadcastToClients.mockClear();
        expect(await svc.closeAllSessionsForTask(taskId, hostId)).toBe(0);
        expect(broadcastToClients).not.toHaveBeenCalled();
      }
      expect(requestHost).not.toHaveBeenCalled();
      const [host] = await db.select().from(hosts).where(eq(hosts.id, hostId));
      expect(host?.metricsJson).toMatchObject({ activeSessions: 2 });

      // 5. releaseIdleHostSessions sweeps pending non-mcp_ approvals for released session IDs only
      await seedTask({
        taskId: 'task_idle_cli',
        sessionId: 'ses_idle_cli',
        sessionStatus: 'idle',
        rpcId: 'rpc_idle_cli',
        withMcp: false,
      });
      await seedTask({
        taskId: 'task_idle_mcp',
        sessionId: 'ses_idle_mcp',
        sessionStatus: 'idle',
        rpcId: 'rpc_idle_mcp',
        withMcp: true,
      });
      idleReleaseSessionIds = ['ses_idle_cli', 'ses_idle_mcp'];
      const idleResult = await svc.releaseIdleHostSessions(hostId, 'owner', 'codex');
      expect(idleResult).toMatchObject({
        ok: true,
        releasedCount: 2,
        releasedSessionIds: ['ses_idle_cli', 'ses_idle_mcp'],
      });
      for (const [taskId, sessionId, expectedTaskStatus] of [
        ['task_idle_cli', 'ses_idle_cli', 'review'],
        ['task_idle_mcp', 'ses_idle_mcp', 'waiting_approval'],
      ] as const) {
        const [ses] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
        expect(ses?.status).toBe('released');
        expect(ses?.endedAt).toBeTruthy();
        const [cliAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_cli`));
        expect(cliAp).toMatchObject({ status: 'denied', decisionNote: '已失效（宿主机会话已释放）' });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
        expect(task?.status).toBe(expectedTaskStatus);
        if (taskId === 'task_idle_mcp') {
          const [mcpAp] = await db.select().from(approvals).where(eq(approvals.id, `${taskId}_mcp`));
          expect(mcpAp?.status).toBe('pending');
        }
      }
    } finally {
      svc.stop();
      await dbHandle.close();
    }
  });

  it('ignores late approval_request for cancelled/completed tasks or ended sessions, and idempotently replays a persisted approval', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      const hostId = 'host_late_guard';
      await db.insert(hosts).values({
        id: hostId, name: 'Late Guard Host', os: 'linux', arch: 'x64', version: '0.4.25',
        tokenHash: 'hash_late_guard', online: true,
      });
      await db.insert(projects).values({
        id: 'proj_late_guard', hostId, name: 'proj', repoPath: '/repo/late', defaultBranch: 'main',
      });
      await db.insert(tasks).values([
        { id: 't_late_cancelled', projectId: 'proj_late_guard', hostId, title: 'Cancelled', status: 'cancelled', harness: 'codex', model: 'gpt-5.4' },
        { id: 't_late_completed', projectId: 'proj_late_guard', hostId, title: 'Completed', status: 'completed', harness: 'codex', model: 'gpt-5.4' },
        { id: 't_late_ended', projectId: 'proj_late_guard', hostId, title: 'Ended Session', status: 'running', harness: 'codex', model: 'gpt-5.4' },
        { id: 't_late_ok', projectId: 'proj_late_guard', hostId, title: 'Valid', status: 'running', harness: 'codex', model: 'gpt-5.4' },
      ]);
      await db.insert(sessions).values([
        { id: 'ses_late_cancelled', taskId: 't_late_cancelled', hostId, harness: 'codex', model: 'gpt-5.4', status: 'running' },
        { id: 'ses_late_completed', taskId: 't_late_completed', hostId, harness: 'codex', model: 'gpt-5.4', status: 'running' },
        { id: 'ses_late_ended', taskId: 't_late_ended', hostId, harness: 'codex', model: 'gpt-5.4', status: 'interrupted', endedAt: new Date() },
        { id: 'ses_late_ok', taskId: 't_late_ok', hostId, harness: 'codex', model: 'gpt-5.4', status: 'running' },
      ]);

      let listener: ((hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) | null = null;
      const broadcasts: WSFrame[] = [];
      const fakeHub = {
        onHostEvent(fn: (hostId: string, env: SequencedEventEnvelope) => Promise<void> | void) { listener = fn; },
        broadcastToClients(frame: WSFrame) { broadcasts.push(frame); },
        async requestHost() { return { ok: true }; },
      } as unknown as HostHub;
      const svc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);
      const emit = async (
        taskId: string,
        sessionId: string,
        seq: number,
        rpcRequestId: string,
      ) => {
        await listener!(hostId, {
          hostId,
          taskId,
          sessionId,
          seq,
          eventType: 'approval_request',
          ts: new Date().toISOString(),
          payload: {
            rpcRequestId,
            harness: 'codex',
            category: 'tool_permission',
            title: '迟到审批',
            commandText: 'echo late',
          },
        });
      };

      await emit('t_late_cancelled', 'ses_late_cancelled', 1, 'rpc_late_cancelled');
      await emit('t_late_completed', 'ses_late_completed', 2, 'rpc_late_completed');
      await emit('t_late_ended', 'ses_late_ended', 3, 'rpc_late_ended');
      expect(await db.select().from(approvals)).toHaveLength(0);
      expect((await db.select().from(tasks).where(eq(tasks.id, 't_late_cancelled')))[0]?.status).toBe('cancelled');
      expect((await db.select().from(tasks).where(eq(tasks.id, 't_late_completed')))[0]?.status).toBe('completed');
      expect((await db.select().from(tasks).where(eq(tasks.id, 't_late_ended')))[0]?.status).toBe('running');
      expect(broadcasts).toHaveLength(0);

      await emit('t_late_ok', 'ses_late_ok', 4, 'rpc_late_ok');
      expect(await db.select().from(approvals)).toHaveLength(1);
      expect((await db.select().from(tasks).where(eq(tasks.id, 't_late_ok')))[0]?.status).toBe('waiting_approval');
      expect(broadcasts.some((f) => f.type === 'task.updated' && (f.payload as { status?: string })?.status === 'waiting_approval')).toBe(true);

      // Replayed event after partial failure must not duplicate the card or resurrect another approval.
      broadcasts.length = 0;
      await emit('t_late_ok', 'ses_late_ok', 5, 'rpc_late_ok');
      expect(await db.select().from(approvals)).toHaveLength(1);
      expect((await db.select().from(tasks).where(eq(tasks.id, 't_late_ok')))[0]?.status).toBe('waiting_approval');
      void svc;
    } finally {
      await dbHandle.close();
    }
  });

  it('task_cancelled cleanup invalidates every pending approval for the task across sessions and categories', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hostId = 'host_cancel_sweep';
    const broadcasts: WSFrame[] = [];
    const fakeHub = {
      onHostEvent() {},
      onHostOnline() {},
      onHostOffline() {},
      isHostOnline() { return false; },
      hasHostCapability() { return false; },
      broadcastToClients(frame: WSFrame) { broadcasts.push(frame); },
      async requestHost() { return { ok: true }; },
    } as unknown as HostHub;
    const svc = new SessionService(db, fakeHub);
    try {
      await db.insert(hosts).values({
        id: hostId, name: 'Cancel Sweep Host', os: 'linux', arch: 'x64', version: '0.4.25',
        tokenHash: 'hash_cancel_sweep', online: false,
      });
      await db.insert(projects).values({
        id: 'proj_cancel_sweep', hostId, name: 'proj', repoPath: '/repo/cancel', defaultBranch: 'main',
      });
      await db.insert(tasks).values({
        id: 't_cancel_sweep', projectId: 'proj_cancel_sweep', hostId, title: 'Cancelled Sweep',
        status: 'cancelled', harness: 'codex', model: 'gpt-5.4',
      });
      await db.insert(sessions).values([
        { id: 'ses_cancel_old', taskId: 't_cancel_sweep', hostId, harness: 'codex', model: 'gpt-5.4', status: 'running', startedAt: new Date(1000) },
        { id: 'ses_cancel_new', taskId: 't_cancel_sweep', hostId, harness: 'codex', model: 'gpt-5.4', status: 'running', startedAt: new Date(2000) },
      ]);
      await db.insert(approvals).values([
        { id: 'apr_cancel_old', taskId: 't_cancel_sweep', sessionId: 'ses_cancel_old', hostId, harness: 'codex', rpcRequestId: 'rpc_cancel_old', category: 'tool_permission', title: 'old', status: 'pending' },
        { id: 'apr_cancel_new', taskId: 't_cancel_sweep', sessionId: 'ses_cancel_new', hostId, harness: 'codex', rpcRequestId: 'rpc_cancel_new', category: 'tool_permission', title: 'new', status: 'pending' },
        { id: 'apr_cancel_mcp', taskId: 't_cancel_sweep', sessionId: 'ses_cancel_new', hostId, harness: 'codex', rpcRequestId: 'mcp_cancel_keep', category: 'ask_human', title: 'mcp', status: 'pending' },
      ]);
      const [taskRow] = await db.select().from(tasks).where(eq(tasks.id, 't_cancel_sweep'));
      await svc.releaseTaskSession(taskRow!, 'owner', 'task_cancelled');
      expect((await db.select().from(approvals).where(eq(approvals.id, 'apr_cancel_old')))[0]?.status).toBe('denied');
      expect((await db.select().from(approvals).where(eq(approvals.id, 'apr_cancel_new')))[0]?.status).toBe('denied');
      expect((await db.select().from(approvals).where(eq(approvals.id, 'apr_cancel_mcp')))[0]?.status).toBe('denied');
      expect((await db.select().from(tasks).where(eq(tasks.id, 't_cancel_sweep')))[0]?.status).toBe('cancelled');
      expect(
        broadcasts.filter(
          (f) => f.type === 'approval.updated' && (f.payload as { status?: string })?.status === 'denied',
        ).map((f) => (f.payload as { approvalId?: string })?.approvalId).sort(),
      ).toEqual(['apr_cancel_mcp', 'apr_cancel_new', 'apr_cancel_old']);
    } finally {
      svc.stop();
      await dbHandle.close();
    }
  });

  it('ordinary direct chat replies never auto-resolve mcp ask_human cards or reset escalated handoff contracts', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    const hostId = 'host_direct_reply_guard';
    const fakeHub = {
      onHostEvent() {},
      onHostOnline() {},
      onHostOffline() {},
      isHostOnline() { return true; },
      hasHostCapability() { return false; },
      broadcastToClients() {},
      async requestHost() { return { ok: true }; },
    } as unknown as HostHub;
    const svc = new SessionService(db, fakeHub);
    try {
      await db.insert(hosts).values({
        id: hostId, name: 'Direct Reply Guard Host', os: 'linux', arch: 'x64', version: '0.4.25',
        tokenHash: 'hash_direct_reply_guard', online: true,
      });
      await db.insert(projects).values({
        id: 'proj_direct_reply_guard', hostId, name: 'proj', repoPath: '/repo/direct', defaultBranch: 'main',
      });
      await db.insert(tasks).values([
        { id: 't_direct_reply_guard', projectId: 'proj_direct_reply_guard', hostId, title: 'Source', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4' },
        { id: 't_direct_reviewer', projectId: 'proj_direct_reply_guard', hostId, title: 'Reviewer', status: 'running', harness: 'claude', model: 'opus' },
      ]);
      await db.insert(sessions).values([
        { id: 'ses_direct_reply_guard', taskId: 't_direct_reply_guard', hostId, harness: 'codex', model: 'gpt-5.4', status: 'running' },
      ]);
      await db.insert(taskHandoffContracts).values({
        id: 'hc_direct_reply', projectId: 'proj_direct_reply_guard', hostId,
        sourceTaskId: 't_direct_reply_guard', reviewerTaskId: 't_direct_reviewer',
        correlationId: 'corr_direct_reply', criteria: 'verify', maxRounds: 3, currentRound: 3,
        status: 'escalated', pendingApprovalId: 'apr_direct_escalate',
      });
      await db.insert(approvals).values([
        {
          id: 'apr_direct_biz', taskId: 't_direct_reply_guard', sessionId: 'ses_direct_reply_guard', hostId,
          harness: 'codex', rpcRequestId: 'mcp_direct_biz', category: 'ask_human', title: '业务提问',
          rawInputJson: { source: 'mcp.ask_human', question: '业务问题？' }, status: 'pending',
        },
        {
          id: 'apr_direct_escalate', taskId: 't_direct_reply_guard', sessionId: 'ses_direct_reply_guard', hostId,
          harness: 'codex', rpcRequestId: 'mcp_escalate_direct', category: 'ask_human', title: '验收升级',
          rawInputJson: { source: 'mcp.acceptance_escalated', contractId: 'hc_direct_reply', roundNo: 3, maxRounds: 3 },
          status: 'pending',
        },
      ]);

      const [task] = await db.select().from(tasks).where(eq(tasks.id, 't_direct_reply_guard'));
      await svc.sendMessage(task!, '普通业务回复：先处理这个问题', undefined, 'owner');

      expect((await db.select().from(approvals).where(eq(approvals.id, 'apr_direct_biz')))[0]?.status).toBe('pending');
      expect((await db.select().from(approvals).where(eq(approvals.id, 'apr_direct_escalate')))[0]?.status).toBe('pending');
      const [contract] = await db.select().from(taskHandoffContracts).where(eq(taskHandoffContracts.id, 'hc_direct_reply'));
      expect(contract).toMatchObject({
        status: 'escalated',
        maxRounds: 3,
        currentRound: 3,
        pendingApprovalId: 'apr_direct_escalate',
      });
    } finally {
      svc.stop();
      await dbHandle.close();
    }
  });

  it('distinguishes pre-send offline 503 from post-delivery unconfirmed 503 wording', async () => {
    const dbHandle = await createDb();
    await dbHandle.ensureSchema();
    const { db } = dbHandle;
    try {
      await db.insert(hosts).values({
        id: 'host_503_wording', name: '503 Wording Host', os: 'linux', arch: 'x64', version: '0.4.25',
        tokenHash: 'hash_503_wording', online: true,
      });
      await db.insert(projects).values({
        id: 'proj_503_wording', hostId: 'host_503_wording', name: 'proj', repoPath: '/repo/503', defaultBranch: 'main',
      });
      await db.insert(tasks).values({
        id: 't_503_wording', projectId: 'proj_503_wording', hostId: 'host_503_wording',
        title: '503', status: 'waiting_approval', harness: 'codex', model: 'gpt-5.4',
      });
      await db.insert(sessions).values({
        id: 'ses_503_wording', taskId: 't_503_wording', hostId: 'host_503_wording',
        harness: 'codex', model: 'gpt-5.4', status: 'waiting_approval',
      });
      await db.insert(approvals).values({
        id: 'apr_503_wording', taskId: 't_503_wording', sessionId: 'ses_503_wording',
        hostId: 'host_503_wording', harness: 'codex', rpcRequestId: 'rpc_503_wording',
        category: 'tool_permission', title: '503', status: 'pending',
      });

      let online = true;
      let rpcError: Error = new Error('Host host_503_wording disconnected (socket_close)');
      const fakeHub = {
        onHostEvent() {},
        isHostOnline() { return online; },
        broadcastToClients() {},
        async requestHost() { throw rpcError; },
      } as unknown as HostHub;
      const svc = new ApprovalService(db, fakeHub, { async notifyOwner() {} } as unknown as PushService);
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('auth' as never, { user: { id: 'u1', username: 'owner' } } as never);
        await next();
      });
      app.route('/api/approvals', createApprovalRoutes(db, svc));

      const disconnectRes = await app.request('/api/approvals/apr_503_wording/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      expect(disconnectRes.status).toBe(503);
      const disconnectBody = (await disconnectRes.json()) as { code?: string; error?: string };
      expect(disconnectBody.code).toBe('host_ack_interrupted');
      expect(disconnectBody.error).toContain('未收到宿主机确认');
      expect(disconnectBody.error).not.toContain('尚未投递');

      online = false;
      rpcError = new Error('Host host_503_wording is offline');
      const offlineRes = await app.request('/api/approvals/apr_503_wording/decide', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'allow_once' }),
      });
      expect(offlineRes.status).toBe(503);
      const offlineBody = (await offlineRes.json()) as { code?: string; error?: string };
      expect(offlineBody.code).toBe('host_offline');
      expect(offlineBody.error).toContain('尚未投递');
      expect((await db.select().from(approvals).where(eq(approvals.id, 'apr_503_wording')))[0]?.status).toBe('pending');
    } finally {
      await dbHandle.close();
    }
  });
});
