import { describe, expect, it } from 'vitest';
import { extractStructuredTool } from './structuredTools';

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
});
