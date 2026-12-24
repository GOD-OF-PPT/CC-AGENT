import { createWSFrame, type SequencedEventEnvelope, type WSFrame } from '@cc-agent/protocol';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ApprovalService, redactSecretQuestionNote } from '../src/approvals/routes.js';
import { createDb } from '../src/db/index.js';
import { approvals, hosts, projects, sessions, tasks } from '../src/db/schema.js';
import {
  parseCodexQuestionReplyTag,
  parseExternalTranscript,
} from '../src/external/transcript.js';
import type { HostHub } from '../src/hosts/hub.js';
import type { PushService } from '../src/push/service.js';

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
              { id: 'sec', header: '密钥', question: '输入密钥', isSecret: true, options: null },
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

      await hostEventListener!('host_q1', {
        hostId: 'host_q1',
        taskId: 'task_q1',
        sessionId: 'ses_q1',
        seq: 3,
        eventType: 'status',
        timestamp: new Date().toISOString(),
        payload: {
          kind: 'approval_resolved_remotely',
          rpcRequestId: 'rpc_remote_2',
        },
      });

      const [remoteAp] = await db.select().from(approvals).where(eq(approvals.rpcRequestId, 'rpc_remote_2'));
      expect(remoteAp?.status).toBe('denied');
      expect(remoteAp?.decisionNote).toBe('已在远端/桌面端处理');

      const [updatedTask] = await db.select().from(tasks).where(eq(tasks.id, 'task_q1'));
      expect(updatedTask?.status).toBe('running');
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
});
