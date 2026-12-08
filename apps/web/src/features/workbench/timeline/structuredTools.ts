import type {
  CanonicalToolEventPayload,
  ToolQuestionItem,
  ToolQuestionOption,
  ToolTodoItem,
} from '@cc-agent/protocol';

export interface StructuredToolExtraction {
  kind: 'todo' | 'question' | 'plan' | null;
  todos?: ToolTodoItem[];
  questions?: ToolQuestionItem[];
  planMarkdown?: string;
  additions?: number;
  deletions?: number;
}

function normalizeTodoStatus(raw: unknown): string {
  const s = String(raw ?? 'pending').trim().toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'finished') return 'completed';
  if (s === 'in_progress' || s === 'in-progress' || s === 'running' || s === 'active') return 'in_progress';
  return 'pending';
}

function parseTodosArray(raw: unknown): ToolTodoItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ToolTodoItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const content = String(obj.content ?? obj.step ?? obj.text ?? obj.title ?? '').trim();
    if (!content) continue;
    const activeForm =
      typeof obj.activeForm === 'string' && obj.activeForm.trim()
        ? obj.activeForm.trim()
        : undefined;
    items.push({
      content,
      status: normalizeTodoStatus(obj.status),
      ...(activeForm ? { activeForm } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

function parseQuestionsArray(raw: unknown): ToolQuestionItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ToolQuestionItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const question = String(obj.question ?? obj.prompt ?? obj.text ?? '').trim();
    if (!question) continue;
    const options: ToolQuestionOption[] = [];
    if (Array.isArray(obj.options)) {
      for (const opt of obj.options) {
        if (typeof opt === 'string' && opt.trim()) {
          options.push({ label: opt.trim() });
        } else if (opt && typeof opt === 'object') {
          const o = opt as Record<string, unknown>;
          const label = String(o.label ?? o.title ?? o.value ?? '').trim();
          if (!label) continue;
          const desc =
            typeof o.description === 'string' && o.description.trim()
              ? o.description.trim()
              : undefined;
          options.push(desc ? { label, description: desc } : { label });
        }
      }
    }
    const header =
      typeof obj.header === 'string' && obj.header.trim() ? obj.header.trim() : undefined;
    items.push({
      question,
      ...(header ? { header } : {}),
      ...(typeof obj.multiSelect === 'boolean' ? { multiSelect: obj.multiSelect } : {}),
      options,
    });
  }
  return items.length > 0 ? items : undefined;
}

function countNonEmptyLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n/g, '\n').split('\n').length;
}

function extractLegacyEditDiffStats(
  toolName: string,
  inp: Record<string, unknown>,
): { additions?: number; deletions?: number } {
  const lower = toolName.toLowerCase();
  if (lower === 'edit' || lower === 'str_replace' || lower === 'replace_file_content') {
    const oldStr = typeof inp.old_string === 'string' ? inp.old_string : '';
    const newStr = typeof inp.new_string === 'string' ? inp.new_string : '';
    if (oldStr || newStr) {
      return {
        additions: countNonEmptyLines(newStr),
        deletions: countNonEmptyLines(oldStr),
      };
    }
  }
  if (lower === 'multiedit' && Array.isArray(inp.edits)) {
    let add = 0;
    let del = 0;
    for (const ed of inp.edits) {
      if (!ed || typeof ed !== 'object') continue;
      const e = ed as Record<string, unknown>;
      if (typeof e.new_string === 'string') add += countNonEmptyLines(e.new_string);
      if (typeof e.old_string === 'string') del += countNonEmptyLines(e.old_string);
    }
    if (add > 0 || del > 0) return { additions: add, deletions: del };
  }
  if (lower === 'write' || lower === 'write_to_file') {
    const content = typeof inp.content === 'string' ? inp.content : '';
    if (content) return { additions: countNonEmptyLines(content), deletions: 0 };
  }
  return {};
}

/**
 * Extracts structured interactive card payloads (`todo`, `question`, `plan`)
 * and line diff stats (`additions`/`deletions`) from both v0.3.1 normalized
 * `CanonicalToolEventPayload` and legacy v0.1.0 raw CLI event payloads.
 */
export function extractStructuredTool(
  rawPayload: Record<string, unknown> | undefined,
  norm: CanonicalToolEventPayload | null | undefined,
): StructuredToolExtraction {
  const raw = rawPayload ?? {};
  const rawInput =
    raw.input && typeof raw.input === 'object'
      ? (raw.input as Record<string, unknown>)
      : raw.update && typeof raw.update === 'object' && (raw.update as Record<string, unknown>).rawInput
        ? ((raw.update as Record<string, unknown>).rawInput as Record<string, unknown>)
        : {};
  const toolName = (norm?.toolName || String(raw.tool ?? raw.toolName ?? '')).trim();
  const toolLower = toolName.toLowerCase();

  let additions =
    typeof norm?.additions === 'number' && Number.isFinite(norm.additions)
      ? norm.additions
      : typeof raw.additions === 'number'
        ? raw.additions
        : undefined;
  let deletions =
    typeof norm?.deletions === 'number' && Number.isFinite(norm.deletions)
      ? norm.deletions
      : typeof raw.deletions === 'number'
        ? raw.deletions
        : undefined;

  if (additions === undefined && deletions === undefined && toolName) {
    const legacyStats = extractLegacyEditDiffStats(toolName, rawInput);
    additions = legacyStats.additions;
    deletions = legacyStats.deletions;
  }

  // 1. Todo list (`TodoWrite`, Codex `update_plan` / `turn/plan/updated`)
  const todos =
    parseTodosArray(norm?.todos) ??
    parseTodosArray(raw.todos) ??
    parseTodosArray(rawInput.todos) ??
    parseTodosArray(rawInput.plan) ??
    parseTodosArray(raw.plan);

  if (todos && todos.length > 0) {
    return { kind: 'todo', todos, additions, deletions };
  }

  // 2. AskUserQuestion
  const questions =
    parseQuestionsArray(norm?.questions) ??
    parseQuestionsArray(raw.questions) ??
    parseQuestionsArray(rawInput.questions);

  if (questions && questions.length > 0) {
    return { kind: 'question', questions, additions, deletions };
  }

  // 3. Proposed Plan (`ExitPlanMode` / `planMarkdown`)
  const planMarkdownRaw =
    typeof norm?.planMarkdown === 'string' && norm.planMarkdown.trim()
      ? norm.planMarkdown.trim()
      : typeof raw.planMarkdown === 'string' && raw.planMarkdown.trim()
        ? raw.planMarkdown.trim()
        : (toolLower === 'exitplanmode' || toolLower === 'proposedplan' || toolLower === 'submit_plan') &&
            typeof rawInput.plan === 'string' &&
            rawInput.plan.trim()
          ? rawInput.plan.trim()
          : undefined;

  if (planMarkdownRaw) {
    return { kind: 'plan', planMarkdown: planMarkdownRaw, additions, deletions };
  }

  return { kind: null, additions, deletions };
}
