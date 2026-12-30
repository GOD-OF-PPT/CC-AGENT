import { describe, expect, it } from 'vitest';
import {
  extractMarkdownQuestions,
  extractQuestionsFromApproval,
  extractStructuredTool,
  formatCodexAsyncQuestionReply,
  parseCodexQuestionReplyDisplay,
  redactQuestionDecisionNoteForLocal,
} from './structuredTools';

describe('Stage 6 structuredTools: v0.3.1 canonical & legacy v0.1.0 fallback parsing', () => {
  it('extracts normalized TodoWrite, AskUserQuestion, ExitPlanMode, and diff stats', () => {
    const todo = extractStructuredTool(
      {},
      {
        toolName: 'TodoWrite',
        category: 'plan',
        summary: 'TodoWrite (2)',
        todos: [
          { content: 'Write tests', status: 'completed' },
          { content: 'Ship feature', status: 'in_progress', activeForm: 'Shipping feature' },
        ],
      },
    );
    expect(todo.kind).toBe('todo');
    expect(todo.todos).toHaveLength(2);
    expect(todo.todos?.[1]?.activeForm).toBe('Shipping feature');

    const question = extractStructuredTool(
      {},
      {
        toolName: 'AskUserQuestion',
        category: 'question',
        summary: 'AskUserQuestion',
        questions: [
          {
            header: '部署策略',
            question: '希望哪种发布方式？',
            multiSelect: false,
            options: [
              { label: '滚动更新', description: '零停机切换' },
              { label: '蓝绿部署' },
            ],
          },
        ],
      },
    );
    expect(question.kind).toBe('question');
    expect(question.questions?.[0]?.options).toHaveLength(2);

    const plan = extractStructuredTool(
      {},
      {
        toolName: 'ExitPlanMode',
        category: 'plan',
        summary: 'ExitPlanMode',
        planMarkdown: '# 实施计划\n\n1. 修改路由\n2. 补齐单测',
      },
    );
    expect(plan.kind).toBe('plan');
    expect(plan.planMarkdown).toContain('# 实施计划');

    const edit = extractStructuredTool(
      {},
      {
        toolName: 'Edit',
        category: 'edit',
        summary: 'Edit src/app.ts',
        additions: 12,
        deletions: 4,
      },
    );
    expect(edit.kind).toBeNull();
    expect(edit.additions).toBe(12);
    expect(edit.deletions).toBe(4);
  });

  it('falls back cleanly for legacy v0.1.0 raw Claude/Codex payloads', () => {
    const legacyTodo = extractStructuredTool(
      {
        tool: 'TodoWrite',
        input: {
          todos: [
            { content: 'Legacy step 1', status: 'done' },
            { step: 'Legacy step 2', status: 'running' },
          ],
        },
      },
      null,
    );
    expect(legacyTodo.kind).toBe('todo');
    expect(legacyTodo.todos?.map((t) => t.status)).toEqual(['completed', 'in_progress']);

    const legacyQuestion = extractStructuredTool(
      {
        tool: 'AskUserQuestion',
        input: {
          questions: [
            {
              question: '选择数据库？',
              options: [{ label: 'PostgreSQL' }, { label: 'SQLite' }],
            },
          ],
        },
      },
      null,
    );
    expect(legacyQuestion.kind).toBe('question');
    expect(legacyQuestion.questions?.[0]?.question).toBe('选择数据库？');

    const legacyPlan = extractStructuredTool(
      {
        tool: 'ExitPlanMode',
        input: { plan: '## Legacy Plan\n- Step A' },
      },
      null,
    );
    expect(legacyPlan.kind).toBe('plan');
    expect(legacyPlan.planMarkdown).toContain('Legacy Plan');

    const legacyEdit = extractStructuredTool(
      {
        tool: 'Edit',
        input: {
          old_string: 'line1\nline2',
          new_string: 'line1\nline2\nline3\nline4',
        },
      },
      null,
    );
    expect(legacyEdit.additions).toBe(4);
    expect(legacyEdit.deletions).toBe(2);
  });

  it('extracts multi-question Q1..Q8 Markdown questionnaire including recommended options and binary Q8', () => {
    const droidReply = `AskUser 工具在本会话不可用，我用文本逐项问。每项都给了选项和我的建议，你可以只回复要改的项，其余按建议执行，或者直接说“全部采纳”。

**Q1. 临时目录的隔离粒度（FR-07）**

Codex 强制的可写边界只能是整个大脑实例临时目录。方案让每个大脑会话用自己的子目录，并在每个大脑任务开始前清空。

- A（建议）接受这种约定隔离，把 PRD FR-07 的措辞改为“只允许写入大脑网关分配的临时目录”。
- B 要求强制隔离，先在 M0 验证 \`thread/start\` 的 \`config\` 参数能否按 thread 单独下发权限配置，不可行再退回 A。
- C 干脆完全只读，不给任何可写目录，前提是 M0 确认工作流不需要写临时文件。

我建议 A，同时在 M0 顺带试一下 B 的可行性，成本很低。

**Q2. 调用记录的范围（FR-05）**

被拒绝的大脑请求没有对应的大脑任务；认证失败的请求连大脑用户是谁都确定不了。

- A（建议）被拒绝的请求写调用记录（任务标识为空），认证失败只写运行日志。PRD 3.2 补充这条例外。
- B 认证失败也写一条记录，只记来源地址，大脑用户留空。
- C 被拒绝的请求也不写调用记录，只写运行日志。代价是 AC-06 按请求标识查不到这类记录。

**Q3. 失败反馈里是否附带会话标识（FR-03）**

- A（建议）附带，方便大脑用户在同一会话里重试，同时修订 PRD FR-03 的措辞。
- B 不附带，只给失败原因类别和请求标识，严格按现在的 PRD 执行。

**Q4. 额外的默认限制（FR-07）**

- A（建议）按方案执行，M0 确认工作流确实依赖某项后再逐项放开。
- B 保留网页搜索，如果项目大脑的工作流会联网查资料。
- C 还有别的位置需要拒绝读取，你补充。

**Q5. 技术栈**

- A（建议）TypeScript 加 Node.js。协议类型可以直接生成，升级 Codex 后一编译就能发现协议变化。
- B Python。官方 \`openai-codex\` SDK 本身就基于 app-server。

**Q6. Codex 版本策略**

- A（建议）单独安装一份固定版本的 Codex CLI，不低于 0.169.0。
- B 直接用 Codex Desktop 内置的 \`codex.exe\`。

**Q7. 确认后是否同步修订 PRD**

- A（建议）我按确认结果把 PRD 更新到 v1.2，并在修订说明里记录改动。
- B 先不动 PRD，差异留在方案 10.2 节，等 M0 验证完一起改。

**Q8. 备份文件 \`PRD.v1.0.md\`**

现在还在工作目录里。要我删掉，还是继续留着？`;

    const extracted = extractMarkdownQuestions(droidReply);
    expect(extracted).not.toBeNull();
    expect(extracted).toHaveLength(8);
    expect(extracted![0]).toMatchObject({
      header: 'Q1',
      question: '临时目录的隔离粒度（FR-07）',
    });
    expect(extracted![0]!.options).toHaveLength(3);
    expect(extracted![0]!.options[0]!.label).toContain('A（建议）');
    expect(extracted![0]!.options[0]!.description).toContain('PRD FR-07');
    expect(extracted![4]!.options[0]!.label).toBe('A（建议） · TypeScript 加 Node.js');
    expect(extracted![7]).toMatchObject({
      header: 'Q8',
    });
    expect(extracted![7]!.options.map((o) => o.label)).toEqual(['删掉', '继续留着']);
  });

  it('does not false-positive on plain numbered summary lists or code-fenced option examples', () => {
    const summaryProse = `需要你确认的事项（方案 10.2 节）
1. **临时目录隔离**：Codex 只能把整个大脑实例的临时目录设为可写。
2. **调用记录范围**：被拒绝的大脑请求也写调用记录。
3. **技术栈**：默认用 TypeScript 和 Node.js。`;
    expect(extractMarkdownQuestions(summaryProse)).toBeNull();

    const fencedCode = `下面是一个示例：
\`\`\`markdown
**Q1. 示例问题**
- A 选项一
- B 选项二
\`\`\``;
    expect(extractMarkdownQuestions(fencedCode)).toBeNull();
  });

  it('extracts questions with ids from Claude and Codex approval rawInputJson payloads', () => {
    const codexQuestions = extractQuestionsFromApproval({
      threadId: 'th_1',
      turnId: 'turn_1',
      questions: [
        {
          id: 'isolation',
          header: 'FR-07',
          question: '临时目录隔离策略？',
          options: [
            { label: '约定隔离', description: '按会话分目录' },
            { label: '强制隔离', description: '验证 thread config' },
          ],
        },
      ],
    });
    expect(codexQuestions).toHaveLength(1);
    expect(codexQuestions![0]!.id).toBe('isolation');
    expect(codexQuestions![0]!.header).toBe('FR-07');

    const claudeQuestions = extractQuestionsFromApproval({
      input: {
        questions: [
          {
            question: '选择发布策略？',
            multiSelect: true,
            options: [{ label: '灰度' }, { label: '全量' }],
          },
        ],
      },
    });
    expect(claudeQuestions).toHaveLength(1);
    expect(claudeQuestions![0]!.multiSelect).toBe(true);
  });

  const businessQuestions = [{ id: 'q1', question: 'Which data set?', options: ['A', 'B'] }];
  const survey = { questions: businessQuestions };
  it.each<[string, Record<string, unknown>]>([
    ['canonical payload', { toolName: 'run_command', ...survey }],
    ['Claude input', { tool: 'Bash', input: survey }],
    ['named ACP rawInput', { params: { toolCall: { name: 'run_command', rawInput: survey } } }],
    ['ACP execute kind', { params: { toolCall: { kind: 'execute', rawInput: survey } } }],
    ['ACP args', { toolCall: { toolName: 'process_survey', args: survey } }],
    ['ACP update', { update: { name: 'run_command', rawInput: survey } }],
  ])('ignores business questions in %s', (_, payload) => {
    expect(extractQuestionsFromApproval(payload)).toBeNull();
    expect(extractStructuredTool(payload, null).kind).toBeNull();
  });

  it('checks the canonical tool identity before using top-level or nested questions', () => {
    const rawInput = { questions: businessQuestions };
    const extracted = extractStructuredTool({ params: { toolCall: { rawInput } } }, {
      toolName: 'run_command',
      category: 'command',
      summary: 'Process a survey',
      questions: [{ question: 'Which data set?', options: [{ label: 'A' }] }],
    });
    expect(extracted.kind).toBeNull();
  });

  it('extracts a credible unnamed ACP question and masks its answer using nested input flags', () => {
    const rawQuestion = { id: 'q1', question: 'Enter a private value', sensitive: true };
    const call = { kind: 'other', title: 'Configuration prompt', rawInput: { questions: [rawQuestion] } };
    const approval = extractQuestionsFromApproval({ params: { toolCall: call } });
    expect(approval).toEqual([{ id: 'q1', question: rawQuestion.question, isSecret: true, options: [] }]);

    const tool = extractStructuredTool({ update: call }, {
      toolName: call.title,
      category: 'other',
      summary: call.title,
      questions: [{ id: 'q1', question: rawQuestion.question, options: [] }],
      questionAnswers: [{ questionItemId: 'q1', answer: 'synthetic-answer-44' }],
    });
    expect(tool).toMatchObject({
      kind: 'question',
      questions: [{ id: 'q1', isSecret: true }],
      resolvedAnswers: [{ questionItemId: 'q1', answer: '••••••', isSecret: true }],
    });
    const malformed = { toolCall: { rawInput: { questions: [{ question: {} }] } } };
    expect(extractQuestionsFromApproval({ params: malformed })).toBeNull();
  });

  it('retains async delivery and secrecy on a named question inside an ACP execution envelope', () => {
    const payload = {
      method: 'session/request_permission',
      params: {
        toolCall: {
          name: 'request_user_input_async',
          kind: 'execute',
          rawInput: { questions: [{ title: 'Enter a private value', is_secret: true, options: null }] },
        },
      },
    };
    expect(extractStructuredTool(payload, null)).toMatchObject({
      kind: 'question',
      questionDelivery: 'async',
      questions: [{ question: 'Enter a private value', isSecret: true, options: [] }],
    });
  });

  it('carries original sensitivity through normalized results and identifies duplicate prompts by ID', () => {
    const marker = 'synthetic-canonical-44';
    const questions = [
      { id: 's', question: '同题', options: [] },
      { id: 'p', question: '同题', options: [] },
    ];
    const tool = extractStructuredTool(
      { input: { questions: [questions[1], { ...questions[0], isSecret: false, sensitive: true }] } },
      {
        toolName: 'request_user_input',
        category: 'question',
        summary: '确认',
        questions,
        questionAnswers: [
          { questionItemId: 'p', question: '同题', answer: '公开' },
          { questionItemId: 's', question: '同题', answer: marker },
          { question: '同题', answer: marker },
        ],
      },
    );
    expect(tool.questions?.[0]?.isSecret).toBe(true);
    expect(tool.resolvedAnswers?.map((a) => a.answer)).toEqual(['公开', '••••••', '••••••']);
    expect(JSON.stringify(tool)).not.toContain(marker);
    expect(questions[0]).not.toHaveProperty('isSecret');
  });

  it('extracts Codex async title/options/isOther/isSecret/questionDelivery/questionAnswers and round-trips XML replies', () => {
    const asyncTool = extractStructuredTool(
      {},
      {
        toolName: 'request_user_input_async',
        category: 'question',
        summary: '确认方案',
        callId: 'call_async_99',
        questionDelivery: 'async',
        questions: [
          {
            id: JSON.stringify(['request_user_input_async', 'call_async_99', 0]),
            header: '范围',
            question: '请确认 [范围提案 v1](/work/proposal.md)？',
            isOther: false,
            options: [{ label: '确认 v1' }, { label: '扩展 v2' }],
          },
          {
            id: JSON.stringify(['request_user_input_async', 'call_async_99', 1]),
            header: '密钥',
            question: '输入发布 Token',
            isSecret: true,
            options: [],
          },
        ],
      },
    );
    expect(asyncTool.kind).toBe('question');
    expect(asyncTool.questionDelivery).toBe('async');
    expect(asyncTool.questions?.[0]?.isOther).toBe(false);
    expect(asyncTool.questions?.[1]?.isSecret).toBe(true);

    // Also verifies raw `title` key support in extractQuestionsFromApproval
    const fromTitle = extractQuestionsFromApproval({
      questions: [{ title: '本周进度如何？', options: null, isOther: true }],
    });
    expect(fromTitle).toHaveLength(1);
    expect(fromTitle?.[0]?.question).toBe('本周进度如何？');
    expect(fromTitle?.[0]?.options).toEqual([]);

    const xml = formatCodexAsyncQuestionReply('call_async_99', asyncTool.questions!, [
      { index: 0, question: asyncTool.questions![0]!.question, answers: ['确认 v1'] },
      { index: 1, question: asyncTool.questions![1]!.question, answers: ['tok-123'] },
    ]);
    expect(xml).toContain('<send_user_message_question_reply>');
    const parsed = parseCodexQuestionReplyDisplay(xml);
    expect(parsed).not.toBeNull();
    expect(parsed?.callIds).toEqual(['call_async_99']);
    expect(parsed?.answers).toHaveLength(2);
    expect(parsed?.displayText).toContain('确认 v1');
  });

  it('preserves isSecret in Codex async replies and masks sensitive answers even without the original question card', () => {
    const questions = [
      { id: '["request_user_input_async","call_sec",0]', question: '确认发布窗口', options: [] },
      {
        id: '["request_user_input_async","call_sec",1]',
        header: '密钥',
        question: '输入发布 Token',
        isSecret: true,
        options: [],
      },
    ];
    const rawXml = formatCodexAsyncQuestionReply('call_sec', questions, [
      { index: 0, question: questions[0]!.question, answers: ['今晚'] },
      { index: 1, question: questions[1]!.question, answers: ['tok-super-secret-9'], isSecret: true },
    ]);
    expect(rawXml).toContain('tok-super-secret-9');
    expect(rawXml).toContain('"isSecret":true');
    const parsedRaw = parseCodexQuestionReplyDisplay(rawXml);
    expect(parsedRaw?.answers[1]).toMatchObject({ answer: '••••••', isSecret: true });
    expect(parsedRaw?.displayText).toContain('••••••');
    expect(parsedRaw?.displayText).not.toContain('tok-super-secret-9');

    const visibleXml = formatCodexAsyncQuestionReply(
      'call_sec',
      questions,
      [
        { index: 0, question: questions[0]!.question, answers: ['今晚'] },
        { index: 1, question: questions[1]!.question, answers: ['tok-super-secret-9'], isSecret: true },
      ],
      { redactSecrets: true },
    );
    expect(visibleXml).not.toContain('tok-super-secret-9');
    expect(visibleXml).toContain('••••••');
    expect(visibleXml).toContain('今晚');
    expect(visibleXml).toContain('"isSecret":true');
  });

  it('redacts secret question decision notes locally for immediate approval convergence', () => {
    const rawInput = {
      questions: [
        { id: 'q_env', question: '发布环境', options: [{ label: 'Staging' }] },
        { id: 'q_sec', header: '密钥', question: '输入 Token', isSecret: true, options: [] },
      ],
    };
    const note = JSON.stringify({
      answers: { 发布环境: 'Staging', 输入Token: 'tok-local-secret' },
      answersById: { q_env: ['Staging'], q_sec: ['tok-local-secret'] },
      answersByIndex: [
        { index: 0, id: 'q_env', question: '发布环境', answers: ['Staging'] },
        { index: 1, id: 'q_sec', question: '输入 Token', answers: ['tok-local-secret'], isSecret: true },
      ],
      summary: '发布环境：Staging；输入 Token：tok-local-secret',
    });
    const redacted = redactQuestionDecisionNoteForLocal(note, rawInput);
    expect(redacted).toBeTruthy();
    expect(redacted).not.toContain('tok-local-secret');
    expect(redacted).toContain('••••••');
    expect(redacted).toContain('Staging');
    // Non-user-question / non-secret notes stay intact
    expect(redactQuestionDecisionNoteForLocal('等待确认', { questions: [{ question: '普通提问' }] })).toBe(
      '等待确认',
    );
    // Secret flags inside the note itself still redact even when rawInputJson omits question metadata
    const selfDescribing = redactQuestionDecisionNoteForLocal(
      JSON.stringify({
        answersByIndex: [
          { index: 0, question: '输入密钥', answers: ['tok-self-desc'], isSecret: true },
        ],
        answers: { 输入密钥: 'tok-self-desc' },
        summary: '输入密钥: tok-self-desc',
      }),
      {},
    );
    expect(selfDescribing).not.toContain('tok-self-desc');
    expect(selfDescribing).toContain('••••••');
  });
});
