// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../Composer';
import { buildTimelineBlocks } from '../ConversationTimeline';
import { QuestionCard, type StructuredQuestionAnswerPayload } from '../timeline/StructuredCards';
import { formatCodexAsyncQuestionReply } from '../timeline/structuredTools';
import { DockedQuestionTray, type DockedQuestionDescriptor } from './DockedQuestionTray';

describe('Codex-style DockedQuestionTray & upgraded QuestionCard', () => {
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes('fine'),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('supports multi-step navigation, isOther=false, isSecret masking, markdown file link clicks, and preserves draft across collapse/expand', async () => {
    const onSubmit = vi.fn<
      (descriptor: DockedQuestionDescriptor, payload: StructuredQuestionAnswerPayload) => Promise<void>
    >(async () => {});
    const onSkip = vi.fn<(descriptor: DockedQuestionDescriptor) => Promise<void>>(async () => {});
    const onOpenFilePath = vi.fn();

    const desc: DockedQuestionDescriptor = {
      key: 'ap:apr_1',
      blockId: 'ap-apr_1',
      source: 'approval',
      approvalId: 'apr_1',
      harness: 'codex',
      questions: [
        {
          id: 'q_scope',
          header: '方案确认',
          question: '请确认 [范围提案 v1](/work/proposal-v1.md) 的实施边界？',
          isOther: false,
          options: [
            { label: '方案 A（推荐）', description: '最小变更集' },
            { label: '方案 B', description: '全量重构' },
          ],
        },
        {
          id: 'q_secret',
          header: '凭证',
          question: '请输入部署密钥',
          isSecret: true,
          options: [],
        },
      ],
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <DockedQuestionTray
          question={desc}
          onSubmit={onSubmit}
          onSkip={onSkip}
          onOpenFilePath={onOpenFilePath}
        />,
      );
    });

    // Step 1 of 2 is shown; isOther=false hides custom text input
    expect(container.textContent).toContain('1 / 2');
    expect(container.querySelector('.v3-question-other-input')).toBeNull();

    // Clicking Markdown file link triggers onOpenFilePath
    const fileLinkBtn = container.querySelector<HTMLButtonElement>('.cc-md-file-chip');
    expect(fileLinkBtn).not.toBeNull();
    act(() => {
      fileLinkBtn!.click();
    });
    expect(onOpenFilePath).toHaveBeenCalledWith('/work/proposal-v1.md', undefined);

    // Select option 1 on step 1
    const firstRadio = container.querySelector<HTMLInputElement>('input[type="radio"]');
    expect(firstRadio).not.toBeNull();
    act(() => {
      firstRadio!.click();
    });

    // Collapse the tray and verify draft is preserved in pill & after re-expanding
    const collapseBtn = container.querySelector<HTMLButtonElement>('.v3-q-collapse-btn');
    expect(collapseBtn).not.toBeNull();
    act(() => {
      collapseBtn!.click();
    });
    expect(container.querySelector('.v3-q-collapsed-pill')).not.toBeNull();
    expect(container.textContent).toContain('已选 1/2');

    // Re-expand
    act(() => {
      container.querySelector<HTMLButtonElement>('.v3-q-collapsed-btn')!.click();
    });
    expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();

    // Navigate to step 2 (secret free-text question)
    const stepTabs = container.querySelectorAll<HTMLButtonElement>('.v3-q-step-pill');
    expect(stepTabs.length).toBe(2);
    act(() => {
      stepTabs[1]!.click();
    });
    expect(container.textContent).toContain('2 / 2');
    expect(container.textContent).toContain('敏感输入 · 自动脱敏');

    const secretInput = container.querySelector<HTMLInputElement>('.v3-question-other-input');
    expect(secretInput).not.toBeNull();
    expect(secretInput!.type).toBe('password');

    // Toggle reveal password
    const revealBtn = container.querySelector<HTMLButtonElement>('.v3-q-secret-toggle');
    expect(revealBtn).not.toBeNull();
    act(() => {
      revealBtn!.click();
    });
    expect(secretInput!.type).toBe('text');

    // Type secret value
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeSetter.call(secretInput!, 'super-secret-token');
      secretInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Submit answers
    const submitBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '提交回答',
    );
    expect(submitBtn).not.toBeNull();
    expect(submitBtn!.disabled).toBe(false);
    await act(async () => {
      submitBtn!.click();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    const [, submittedPayload] = onSubmit.mock.calls[0]!;
    expect(submittedPayload.answersById).toEqual({
      q_scope: ['方案 A（推荐）'],
      q_secret: ['super-secret-token'],
    });
    // Summary string masks the secret value
    expect(submittedPayload.summary).not.toContain('super-secret-token');
    expect(submittedPayload.summary).toContain('••••••');

    act(() => {
      root.unmount();
    });
  });

  it('masks isSecret answers in QuestionCard answered receipt view', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <QuestionCard
          questions={[
            { id: 's1', header: '密码', question: '输入服务密码', isSecret: true, options: [] },
          ]}
          interactive={false}
          forceExpand={true}
          resolvedAnswers={[{ questionItemId: 's1', question: '输入服务密码', answer: 'should-be-masked', isSecret: true }]}
        />,
      );
    });

    expect(container.textContent).toContain('✓ 已回答');
    expect(container.textContent).toContain('••••••');
    expect(container.textContent).not.toContain('should-be-masked');

    act(() => {
      root.unmount();
    });
  });

  it('filters user_question approvals out of Composer Allow-Once strip and renders DockedQuestionTray instead', () => {
    const now = new Date().toISOString();
    const qApproval = {
      id: 'apr_q_1',
      taskId: 't_1',
      sessionId: 'ses_1',
      hostId: 'h_1',
      harness: 'codex' as const,
      category: 'user_question',
      title: '需要你确认部署策略',
      commandText: null,
      filePath: null,
      rawInputJson: {
        questions: [
          { id: 'deploy', header: '部署', question: '选择部署方式', options: [{ label: '灰度' }] },
        ],
      },
      status: 'pending' as const,
      decisionNote: null,
      requestedAt: now,
      resolvedAt: null,
    };

    const dockedQuestion: DockedQuestionDescriptor = {
      key: 'ap:apr_q_1',
      blockId: 'ap-apr_q_1',
      source: 'approval',
      approvalId: 'apr_q_1',
      harness: 'codex',
      questions: [{ id: 'deploy', header: '部署', question: '选择部署方式', options: [{ label: '灰度' }] }],
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(
        <Composer
          composerMode="task"
          threadKey="task:t_1"
          activeTask={{
            id: 't_1',
            projectId: 'p_1',
            hostId: 'h_1',
            title: 'Test',
            description: '',
            status: 'waiting_approval',
            mode: 'worktree',
            branchName: 'main',
            worktreePath: '/tmp/repo',
            baseBranch: 'main',
            harness: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'xhigh',
            permissionLevel: 'auto_in_worktree',
            queueOrder: 0,
            queuedOffline: false,
            source: 'manual',
            prUrl: null,
            prNumber: null,
            createdAt: now,
            updatedAt: now,
          }}
          activeTaskPriorHarnesses={[]}
          activeHost={null}
          activeProjectId="p_1"
          modelCatalogs={[]}
          currentHarness="codex"
          currentModel="gpt-6.2-sol"
          currentEffort="xhigh"
          currentPerm="auto_in_worktree"
          draftMode="worktree"
          onChangeDraftHarness={() => {}}
          onChangeModel={() => {}}
          onChangeEffort={() => {}}
          onChangePerm={() => {}}
          onChangeDraftMode={() => {}}
          prompt=""
          onChangePrompt={() => {}}
          chips={[]}
          onChangeChips={() => {}}
          attachments={[]}
          onChangeAttachments={() => {}}
          queueItems={[]}
          onDeleteQueueItem={async () => {}}
          onPromoteQueueItem={async () => {}}
          onResumeQueue={async () => {}}
          pendingApprovals={[qApproval]}
          dockedQuestion={dockedQuestion}
          onSubmitDockedQuestion={async () => {}}
          onDecideApproval={async () => {}}
          workspaceFiles={[]}
          recentTasks={[]}
          busy={false}
          canCreateNew={false}
          onSubmit={async () => {}}
          onImmediateSwitchHarness={async () => {}}
          onInterrupt={async () => {}}
          onOpenDiff={() => {}}
          onOpenSwitchStrip={() => {}}
          onZoomImage={() => {}}
          onError={() => {}}
          onNotice={() => {}}
        />,
      );
    });

    // Generic Allow-Once approval strip MUST NOT appear for user_question
    expect(container.querySelector('.v3-pending-approval-bar')).toBeNull();
    expect(container.textContent).not.toContain('允许本次');
    // DockedQuestionTray MUST render instead
    expect(container.querySelector('.v3-docked-question-tray')).not.toBeNull();
    expect(container.textContent).toContain('选择部署方式');

    act(() => {
      root.unmount();
    });
  });

  it('matches live <send_user_message_question_reply> user messages back to question blocks in buildTimelineBlocks', () => {
    const callId = 'call_live_async_7';
    const qItem = {
      id: JSON.stringify(['request_user_input_async', callId, 0]),
      question: '确认继续执行第 2 阶段？',
      options: [{ label: '确认继续' }, { label: '暂缓' }],
    };
    const replyXml = formatCodexAsyncQuestionReply(callId, [qItem], [
      { index: 0, question: qItem.question, answers: ['确认继续'] },
    ]);

    const blocks = buildTimelineBlocks({
      harness: 'codex',
      liveEvents: [
        {
          id: 'ev_1',
          seq: 1,
          sessionId: 'ses_1',
          eventType: 'tool_call',
          createdAt: '2026-12-10T10:00:00.000Z',
          payload: {
            toolName: 'request_user_input_async',
            category: 'question',
            summary: '确认继续执行第 2 阶段？',
            callId,
            questionDelivery: 'async',
            questions: [qItem],
          },
        },
        {
          id: 'ev_2',
          seq: 2,
          sessionId: 'ses_1',
          eventType: 'message',
          createdAt: '2026-12-10T10:00:15.000Z',
          payload: {
            role: 'user',
            text: replyXml,
          },
        },
      ],
    });

    const qBlock = blocks.find((b) => b.type === 'question');
    const uBlock = blocks.find((b) => b.type === 'message' && b.role === 'user');
    expect(qBlock && qBlock.type === 'question' ? qBlock.resolvedAnswers : undefined).toEqual([
      {
        questionItemId: JSON.stringify(['request_user_input_async', callId, 0]),
        question: '确认继续执行第 2 阶段？',
        answer: '确认继续',
      },
    ]);
    expect(uBlock && uBlock.type === 'message' ? uBlock.text : '').toBe('已回答提问：确认继续');
  });
});
