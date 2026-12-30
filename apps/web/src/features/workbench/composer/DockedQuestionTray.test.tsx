// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../../lib/api';
import { Composer } from '../Composer';
import { buildTimelineBlocks } from '../ConversationTimeline';
import { QuestionCard, type StructuredQuestionAnswerPayload } from '../timeline/StructuredCards';
import { extractQuestionsFromApproval, formatCodexAsyncQuestionReply } from '../timeline/structuredTools';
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
    vi.unstubAllGlobals();
  });

  function mountTray(
    key: string,
    onSubmit: (desc: DockedQuestionDescriptor, payload: StructuredQuestionAnswerPayload) => Promise<void>,
    onSkip?: () => Promise<void>,
  ) {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const question: DockedQuestionDescriptor = {
      key,
      blockId: key,
      source: 'approval',
      questions: [
        {
          id: 'scope',
          question: '选择范围',
          multiSelect: true,
          options: [{ label: 'A（推荐）' }, { label: 'B' }],
        },
        { id: 'note', question: '补充说明', options: [] },
      ],
    };
    const render = (desc: DockedQuestionDescriptor | null = question) => {
      act(() => {
        root.render(desc && <DockedQuestionTray question={desc} onSubmit={onSubmit} onSkip={onSkip} />);
      });
    };
    const button = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label))!;
    const input = () => container.querySelector<HTMLInputElement>('.v3-question-other-input')!;
    const type = (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input(), value);
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    render();
    return { container, root, question, render, button, input, type };
  }

  it('locks all edits and dismissal immediately, preserves the original deadline on remount, and retries the full draft after an offline failure', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('innerWidth', 320);
    let reject!: (err: Error) => void;
    const onSubmit = vi.fn<(desc: DockedQuestionDescriptor, payload: StructuredQuestionAnswerPayload) => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, fail) => {
        reject = fail;
      }))
      .mockResolvedValueOnce(undefined);
    const onSkip = vi.fn(async () => {});
    const { container, root, question, render, button, input, type } = mountTray('pending-submit', onSubmit, onSkip);
    const options = () => container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    act(() => {
      options()[0]!.click();
      options()[1]!.click();
    });
    type('额外选项');
    const key = (name: string, init: KeyboardEventInit = {}) =>
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
    act(() => {
      input().dispatchEvent(key('Enter', { isComposing: true }));
      input().dispatchEvent(key('Enter', { keyCode: 229 }));
      input().dispatchEvent(key('Escape', { keyCode: 229 }));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    // IME-composing Escape (keyCode 229) must not collapse the tray either.
    expect(container.querySelector('.v3-q-collapsed-pill')).toBeNull();
    const submit = button('提交已答');
    act(() => {
      submit.click();
      submit.click();
      button('跳过提问').click();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSkip).not.toHaveBeenCalled();
    expect(input().disabled).toBe(true);
    expect(Array.from(options()).every((option) => option.disabled)).toBe(true);
    for (const label of ['提交已答', '跳过提问', '一键选建议项', '收起', '下一题']) {
      expect(button(label)?.disabled, label).toBe(true);
    }
    const card = container.querySelector('.v3-question-card')!;
    const escape = key('Escape');
    act(() => {
      card.dispatchEvent(escape);
      card.dispatchEvent(key('2'));
      card.dispatchEvent(key('ArrowRight'));
      card.dispatchEvent(key('Enter', { ctrlKey: true }));
    });
    expect(escape.defaultPrevented).toBe(true);
    expect(card.getAttribute('data-escape-trap')).toBe('true');
    for (let i = 0; i < 2; i++) {
      act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
      expect(container.querySelector('.v3-q-collapsed-pill')).toBeNull();
    }
    expect(onSubmit).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(100); });
    render(null);
    // Exceed the ordinary draft cache limit while the first request is still pending.
    for (let i = 0; i < 41; i++) {
      render({ ...question, key: `draft-${i}` });
      type('其他问题');
    }
    render();
    expect(input().disabled).toBe(true);
    expect(input().value).toBe('额外选项');
    act(() => { vi.advanceTimersByTime(49); });
    expect(container.textContent).not.toContain('发送中…');
    act(() => { vi.advanceTimersByTime(1); });
    expect(button('发送中…').disabled).toBe(true);
    expect(button('跳过提问').disabled).toBe(true);

    render(null);
    await act(async () => { reject(new TypeError('Failed to fetch')); });
    render();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('网络连接异常');
    expect(Array.from(options()).every((option) => option.checked)).toBe(true);
    expect(input().value).toBe('额外选项');
    await act(async () => { button('重试提交').click(); });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    expect(onSubmit.mock.calls[1]![1].answersById.scope).toEqual(['A（推荐）', 'B', '额外选项']);
    expect(container.textContent).toContain('✓ 已回答');
    act(() => root.unmount());
  });

  it('keeps confirmed skip separate from submit across thread changes and retries only the failed action', async () => {
    vi.useFakeTimers();
    let reject!: (err: Error) => void;
    const onSkip = vi.fn<() => Promise<void>>()
      .mockImplementationOnce(() => new Promise<void>((_, fail) => {
        reject = fail;
      }))
      .mockResolvedValueOnce(undefined);
    const onSubmit = vi.fn(async () => {});
    const { container, root, question, render, button, input, type } = mountTray('pending-skip', onSubmit, onSkip);
    type('原线程草稿');
    act(() => button('跳过提问').click());
    expect(onSkip).not.toHaveBeenCalled();
    act(() => button('确认放弃').click());
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(button('跳过提问').disabled).toBe(true);
    expect(button('提交已答').disabled).toBe(true);
    expect(button('收起').disabled).toBe(true);
    // 0-150ms: silent lock without prematurely relabeling either action button.
    expect(container.textContent).not.toContain('跳过中…');
    expect(container.textContent).not.toContain('发送中…');
    act(() => { vi.advanceTimersByTime(150); });
    expect(button('跳过中…').disabled).toBe(true);
    expect(container.textContent).not.toContain('发送中…');
    expect(button('提交已答').disabled).toBe(true);
    const other = { ...question, key: 'other-thread' };
    render(other);
    type('新线程草稿');
    // In-flight state is strictly isolated per question key.
    expect(button('提交已答').disabled).toBe(false);
    expect(container.textContent).not.toContain('跳过中…');
    expect(container.textContent).not.toContain('发送中…');
    await act(async () => { reject(new ApiError(503, '宿主机离线')); });
    expect(input().value).toBe('新线程草稿');
    expect(container.querySelector('[role="alert"]')).toBeNull();
    render();
    expect(input().value).toBe('原线程草稿');
    expect(container.textContent).toContain('宿主机离线');
    act(() => button('收起').click());
    act(() => button('展开作答').click());
    expect(container.textContent).toContain('宿主机离线');
    await act(async () => { button('重试跳过').click(); });
    expect(onSkip).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('已跳过');
    render(other);
    expect(input().value).toBe('新线程草稿');
    render();
    expect(input()).toBeNull();
    expect(container.textContent).toContain('已跳过');
    act(() => root.unmount());
  });

  it.each(['submit', 'skip'] as const)('keeps the %s receipt when the original request completes after remount', async (action) => {
    let complete!: () => void;
    const request = new Promise<void>((resolve) => { complete = resolve; });
    const onSubmit = vi.fn(() => request);
    const onSkip = vi.fn(() => request);
    const { container, root, render, button, input, type } = mountTray(`remount-${action}`, onSubmit, onSkip);

    if (action === 'submit') {
      type('这份草稿已提交');
      act(() => button('提交已答').click());
    } else {
      act(() => button('跳过提问').click());
    }
    render(null);
    render();
    expect(button('跳过提问').disabled).toBe(true);
    await act(async () => { complete(); });
    expect(input()).toBeNull();
    expect(container.textContent).toContain(action === 'submit' ? '这份草稿已提交' : '已跳过');
    expect(action === 'submit' ? onSubmit : onSkip).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it('keeps the draft through in-flight 409 and reopens terminal 409 as a read-only receipt', async () => {
    const onSubmit = vi.fn()
      .mockRejectedValueOnce(new ApiError(409, 'HTTP 409', { code: 'approval_in_flight' }))
      .mockRejectedValueOnce(new ApiError(409, 'HTTP 409', { code: 'session_inactive' }));
    const refresh = vi.fn(async () => {});
    const { container, root, question, render, button, input, type } = mountTray('approval-conflict', onSubmit);
    const descriptor = { ...question, onRefreshApproval: refresh };
    render(descriptor);
    type('原位重试草稿');
    await act(async () => { button('提交已答').click(); });
    expect(container.textContent).toContain('另一端正在提交');
    expect(input().value).toBe('原位重试草稿');
    expect(button('刷新状态')).toBeTruthy();
    await act(async () => { button('重试提交').click(); });
    render(null);
    render(descriptor);
    expect(input()).toBeNull();
    expect(container.textContent).toContain('已失效');
    await act(async () => { button('刷新状态').click(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
  });

  const flags = ['isSecret', 'is_secret', 'sensitive', 'secret', 'password'];
  it.each(flags)('masks %s in stepped input, summary and local receipt across collapse/expand', async (flag) => {
    const onSubmit = vi.fn<
      (descriptor: DockedQuestionDescriptor, payload: StructuredQuestionAnswerPayload) => Promise<void>
    >(async () => {});
    const onSkip = vi.fn<(descriptor: DockedQuestionDescriptor) => Promise<void>>(async () => {});
    const onOpenFilePath = vi.fn();

    const desc: DockedQuestionDescriptor = {
      key: `ap:apr_1:${flag}`,
      blockId: 'ap-apr_1',
      source: 'approval',
      approvalId: 'apr_1',
      harness: 'codex',
      questions: extractQuestionsFromApproval({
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
            [flag]: true,
            options: [],
          },
        ],
      })!,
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
      nativeSetter.call(secretInput!, 'synthetic-answer-draft-44');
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
      q_secret: ['synthetic-answer-draft-44'],
    });
    // Summary string masks the secret value
    expect(submittedPayload.summary).not.toContain('synthetic-answer-draft-44');
    expect(submittedPayload.summary).toContain('••••••');

    // The post-submit receipt view inside the docked tray also masks secret answers.
    const receiptHead = container.querySelector<HTMLButtonElement>('.v3-approval-receipt-head');
    expect(receiptHead).not.toBeNull();
    act(() => {
      receiptHead!.click();
    });
    expect(container.textContent).toContain('✓ 已回答');
    expect(container.textContent).toContain('••••••');
    expect(container.textContent).not.toContain('synthetic-answer-draft-44');

    act(() => {
      root.unmount();
    });
  });

  it('never flashes a loading label on sub-150ms failures, isolates busy Esc/keyboard capture, and retries inline with the preserved draft', async () => {
    vi.useFakeTimers();
    let rejectFirst!: (err: unknown) => void;
    let resolveSecond!: () => void;
    const onSubmitStructured = vi
      .fn<(payload: StructuredQuestionAnswerPayload, summary: string) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, fail) => {
            rejectFirst = fail;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((res) => {
            resolveSecond = res;
          }),
      );
    const onRequestCollapse = vi.fn();
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    act(() => {
      root.render(
        <QuestionCard
          questions={[{ id: 'q_free', header: '补充', question: '请描述本次变更范围', options: [] }]}
          interactive={true}
          onRequestCollapse={onRequestCollapse}
          onSubmitStructured={onSubmitStructured}
        />,
      );
    });
    const input = () => container.querySelector<HTMLInputElement>('.v3-question-other-input')!;
    const findBtn = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes(label),
      )!;
    const card = () => container.querySelector<HTMLElement>('.v3-question-card')!;
    const key = (name: string, init: KeyboardEventInit = {}) =>
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input(),
        '完整草稿内容',
      );
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });

    // IME 229 Escape is ignored by the card guard; idle Escape routes to collapse.
    act(() => {
      const imeEscape = key('Escape', { keyCode: 229 });
      card().dispatchEvent(imeEscape);
      expect(imeEscape.defaultPrevented).toBe(false);
    });
    expect(onRequestCollapse).not.toHaveBeenCalled();
    act(() => {
      const idleEscape = key('Escape');
      card().dispatchEvent(idleEscape);
      expect(idleEscape.defaultPrevented).toBe(true);
    });
    expect(onRequestCollapse).toHaveBeenCalledTimes(1);

    // Sub-150ms 502 failure: locked immediately, never flashes 发送中…, keeps draft for in-place retry.
    act(() => findBtn('提交回答').click());
    expect(findBtn('提交回答').disabled).toBe(true);
    expect(input().disabled).toBe(true);
    expect(container.textContent).not.toContain('发送中…');
    act(() => {
      vi.advanceTimersByTime(40);
    });
    await act(async () => {
      rejectFirst(new ApiError(502, '宿主机 RPC 调用失败，请稍后重试'));
      await Promise.resolve();
    });
    expect(input().disabled).toBe(false);
    expect(input().value).toBe('完整草稿内容');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      '宿主机 RPC 调用失败',
    );
    const retrySubmit = findBtn('重试提交');
    expect(retrySubmit).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(container.textContent).not.toContain('发送中…');

    // Retry: delayed label at exactly 150ms, busy Escape captured without bubbling, navigation keys suppressed.
    act(() => retrySubmit.click());
    expect(onSubmitStructured).toHaveBeenCalledTimes(2);
    const windowKeySpy = vi.fn();
    window.addEventListener('keydown', windowKeySpy);
    try {
      act(() => {
        vi.advanceTimersByTime(149);
      });
      expect(container.textContent).not.toContain('发送中…');
      const busyEscape = key('Escape');
      const enter = key('Enter');
      const arrow = key('ArrowRight');
      const digit = key('2');
      act(() => {
        card().dispatchEvent(busyEscape);
        card().dispatchEvent(enter);
        card().dispatchEvent(arrow);
        card().dispatchEvent(digit);
      });
      expect(busyEscape.defaultPrevented).toBe(true);
      expect(enter.defaultPrevented).toBe(true);
      expect(arrow.defaultPrevented).toBe(true);
      expect(digit.defaultPrevented).toBe(true);
      expect(onRequestCollapse).toHaveBeenCalledTimes(1);
      expect(windowKeySpy).not.toHaveBeenCalled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(findBtn('发送中…').disabled).toBe(true);
      expect(container.textContent).not.toContain('跳过中…');
    } finally {
      window.removeEventListener('keydown', windowKeySpy);
    }
    await act(async () => {
      resolveSecond();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('✓ 已回答');
    act(() => root.unmount());
  });

  it('masks duplicate-label legacy receipts, raw summaries and retry diagnostics', async () => {
    const marker = 'synthetic-replay-44';
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const questions = extractQuestionsFromApproval({ params: { questions: [
      { id: 'public', header: '同名', question: '同题' },
      { id: 'private', header: '同名', question: '同题', secret: true },
    ] } })!;
    const replay = (resolvedNote: string) => act(() => {
      root.render(
        <QuestionCard questions={questions} interactive={false} forceExpand
          resolvedStatus="allowed" resolvedNote={resolvedNote} />,
      );
    });
    replay(JSON.stringify({
      answersById: { public: ['普通回答'], private: [marker] },
      answers: { 同题: marker },
      answersByIndex: [{ id: 'private', index: 0, question: '同题', answers: [marker] }],
      summary: '•••••• ' + marker,
    }));
    expect(container.textContent).toContain('普通回答');
    expect(container.textContent).toContain('••••••');
    expect(container.innerHTML).not.toContain(marker);
    for (const note of ['•••••• ' + marker, JSON.stringify({ summary: '•••••• ' + marker })]) {
      replay(note);
      expect(container.innerHTML).not.toContain(marker);
      expect(container.textContent).toContain('••••••');
    }
    const onSubmit = vi.fn(async () => { throw new Error(marker); });
    act(() => {
      root.render(
        <QuestionCard key="retry" questions={questions.slice(1)} interactive
          onSubmitStructured={onSubmit} />,
      );
    });
    const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, marker);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === '提交回答')!.click();
    });
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(input.type).toBe('password');
    expect(input.value).toBe(marker);
    expect(container.textContent).not.toContain(marker);
    act(() => root.unmount());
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

  it('never overwrites hand-picked multi-select/custom answers when applying recommendations', async () => {
    const onSubmit = vi.fn<
      (payload: StructuredQuestionAnswerPayload, summary: string) => Promise<void>
    >(async () => {});
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    act(() => {
      root.render(
        <QuestionCard
          questions={[
            {
              id: 'q_scope',
              header: '范围',
              question: '选择范围',
              multiSelect: true,
              options: [{ label: 'A（推荐）' }, { label: 'B' }],
            },
            { id: 'q_note', header: '说明', question: '补充说明', options: [] },
          ]}
          interactive
          onSubmitStructured={onSubmit}
        />,
      );
    });
    const options = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
    const inputs = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('.v3-question-other-input'));
    const setVal = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const btn = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes(label),
      );

    // Hand-pick B + custom text; fill the free-text question manually.
    act(() => {
      options()[1]!.click();
    });
    act(() => {
      setVal(inputs()[0]!, '手选补充');
      setVal(inputs()[1]!, '已填说明');
    });
    act(() => {
      btn('一键选建议项')!.click();
    });
    expect(options()[0]!.checked).toBe(false);
    expect(options()[1]!.checked).toBe(true);
    expect(inputs()[0]!.value).toBe('手选补充');
    expect(inputs()[1]!.value).toBe('已填说明');
    expect(container.textContent).toContain('不会覆盖');
    expect(btn('撤销填入')).toBeUndefined();

    act(() => {
      btn('提交回答')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0].answersById.q_scope).toEqual(['B', '手选补充']);
    expect(onSubmit.mock.calls[0]![0].answersById.q_note).toEqual(['已填说明']);
    act(() => root.unmount());
  });

  it('fills only unanswered recommended questions and supports undo without clearing custom text', () => {
    const onSubmit = vi.fn<
      (payload: StructuredQuestionAnswerPayload, summary: string) => Promise<void>
    >(async () => {});
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    act(() => {
      root.render(
        <QuestionCard
          questions={[
            {
              id: 'q_scope',
              header: '范围',
              question: '选择范围',
              options: [{ label: 'A（推荐）' }, { label: 'B' }],
            },
            { id: 'q_note', header: '说明', question: '补充说明', options: [] },
          ]}
          interactive
          onSubmitStructured={onSubmit}
        />,
      );
    });
    const radios = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const inputs = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('.v3-question-other-input'));
    const setVal = (el: HTMLInputElement, value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const btn = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes(label),
      );

    act(() => {
      setVal(inputs()[1]!, '保留说明');
    });
    act(() => {
      btn('一键选建议项')!.click();
    });
    expect(radios()[0]!.checked).toBe(true);
    expect(inputs()[1]!.value).toBe('保留说明');
    expect(container.textContent).toContain('已为 1 道未作答');
    const undoBtn = btn('撤销填入');
    expect(undoBtn).toBeTruthy();
    act(() => {
      undoBtn!.click();
    });
    expect(radios()[0]!.checked).toBe(false);
    expect(inputs()[1]!.value).toBe('保留说明');
    act(() => root.unmount());
  });

  it('shows Chinese inline validation when submitting blank or whitespace-only free-text answers via Enter or submit', async () => {
    const onSubmit = vi.fn<
      (payload: StructuredQuestionAnswerPayload, summary: string) => Promise<void>
    >(async () => {});
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    act(() => {
      root.render(
        <QuestionCard
          questions={[{ id: 'q_free', header: '补充', question: '请描述本次变更范围', options: [] }]}
          interactive
          onSubmitStructured={onSubmit}
        />,
      );
    });
    const input = () => container.querySelector<HTMLInputElement>('.v3-question-other-input')!;
    const setVal = (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
          input(),
          value,
        );
        input().dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    const key = (name: string) =>
      new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true });
    const btn = (label: string) =>
      Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes(label),
      )!;

    // Blank Enter: never silently swallowed; surfaces inline Chinese validation + focuses input.
    const blankEnter = key('Enter');
    act(() => {
      input().dispatchEvent(blankEnter);
    });
    expect(blankEnter.defaultPrevented).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    const alertText = () => container.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alertText()).toContain('请填写回答内容');
    expect(alertText()).toContain('空格');
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(document.activeElement).toBe(input());

    // Whitespace-only enter also validates and keeps the draft untouched.
    setVal('   ');
    act(() => {
      input().dispatchEvent(key('Enter'));
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(alertText()).toContain('请填写回答内容');
    expect(input().value).toBe('   ');

    // Clicking submit while blank surfaces the same inline validation instead of doing nothing.
    setVal('');
    act(() => {
      btn('提交回答').click();
    });
    expect(onSubmit).not.toHaveBeenCalled();
    expect(alertText()).toContain('不能为空');

    // Valid text clears validation and submits via Enter.
    setVal('完整回答');
    act(() => {
      input().dispatchEvent(key('Enter'));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]![0].answersById.q_free).toEqual(['完整回答']);
    act(() => root.unmount());
  });
});
