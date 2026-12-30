import type {
  CanonicalToolEventPayload,
  ToolQuestionAnswerItem,
  ToolQuestionItem,
  ToolQuestionOption,
  ToolTodoItem,
} from '@cc-agent/protocol';

export interface InteractiveQuestionItem extends ToolQuestionItem {
  id?: string;
  isOther?: boolean;
  isSecret?: boolean;
}

export interface StructuredToolExtraction {
  kind: 'todo' | 'question' | 'plan' | null;
  todos?: ToolTodoItem[];
  questions?: InteractiveQuestionItem[];
  questionDelivery?: 'blocking' | 'async';
  resolvedAnswers?: ToolQuestionAnswerItem[];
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
  let candidate: unknown = raw;
  if (typeof candidate === 'string' && candidate.trim().startsWith('[')) {
    try {
      candidate = JSON.parse(candidate.trim());
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(candidate)) return undefined;
  const items: ToolTodoItem[] = [];
  for (const entry of candidate) {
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

export function isSecretQuestion(value: object): boolean {
  const q = value as Record<string, unknown>;
  return q.isSecret === true || q.is_secret === true || q.sensitive === true ||
    q.password === true || q.secret === true;
}

// A repeated prompt/header is not an identity. Only fall back to an unambiguous label.
export function questionIndex(
  questions: readonly InteractiveQuestionItem[],
  id?: string,
  label?: string,
  index?: number,
): number {
  if (id) {
    const byId = questions.findIndex((q) => q.id === id);
    if (byId >= 0) return byId;
  }
  if (index !== undefined) {
    const atIndex = questions[index];
    if (atIndex && (!label || atIndex.question === label || atIndex.header === label)) return index;
  }
  if (!label) return -1;
  const matches = questions.filter((q) => q.question === label || q.header === label || q.id === label);
  return matches.length === 1 ? questions.indexOf(matches[0]!) : -1;
}

// Canonical tool results can omit flags carried by the raw input or the initial call.
export function inheritQuestionSensitivity(
  questions: InteractiveQuestionItem[],
  original?: readonly InteractiveQuestionItem[],
): InteractiveQuestionItem[] {
  if (!original?.some(isSecretQuestion)) return questions;
  return questions.map((q, index) => {
    const source = original[questionIndex(original, q.id, q.question, index)];
    if (source && isSecretQuestion(source)) return { ...q, isSecret: true };
    return q;
  });
}

export function maskQuestionAnswer(
  questions: readonly InteractiveQuestionItem[],
  answer: ToolQuestionAnswerItem,
): ToolQuestionAnswerItem {
  const index = questionIndex(questions, answer.questionItemId, answer.question);
  const secret = isSecretQuestion(answer) || (index >= 0
    ? questions[index]?.isSecret
    : questions.some((q) => q.isSecret));
  return secret ? { ...answer, answer: '••••••', isSecret: true } : answer;
}

function parseQuestionsArray(raw: unknown): InteractiveQuestionItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: InteractiveQuestionItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const prompt = obj.question ?? obj.prompt ?? obj.title ?? obj.text;
    if (typeof prompt !== 'string' || !prompt.trim()) continue;
    const question = prompt.trim();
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
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
    const header =
      typeof obj.header === 'string' && obj.header.trim() ? obj.header.trim() : undefined;
    const multiSelect =
      typeof obj.multiSelect === 'boolean'
        ? obj.multiSelect
        : typeof obj.multi_select === 'boolean'
          ? obj.multi_select
          : undefined;
    const isOther =
      typeof obj.isOther === 'boolean'
        ? obj.isOther
        : typeof obj.is_other === 'boolean'
          ? obj.is_other
          : undefined;
    const isSecret = isSecretQuestion(obj);
    items.push({
      ...(id ? { id } : {}),
      question,
      ...(header ? { header } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
      ...(isOther !== undefined ? { isOther } : {}),
      ...(isSecret || obj.isSecret === false || obj.is_secret === false ? { isSecret } : {}),
      options,
    });
  }
  return items.length > 0 ? items : undefined;
}

function parseQuestionAnswersArray(raw: unknown): ToolQuestionAnswerItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ToolQuestionAnswerItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const o = entry as Record<string, unknown>;
    const answer = typeof o.answer === 'string' ? o.answer.trim() : '';
    if (!answer) continue;
    const questionItemId =
      typeof o.questionItemId === 'string' && o.questionItemId.trim()
        ? o.questionItemId.trim()
        : undefined;
    const question =
      typeof o.question === 'string' && o.question.trim() ? o.question.trim() : undefined;
    const isSecret = isSecretQuestion(o);
    items.push({
      ...(questionItemId ? { questionItemId } : {}),
      ...(question ? { question } : {}),
      answer: isSecret ? '••••••' : answer,
      ...(isSecret ? { isSecret: true } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

export function extractAsyncCallIdFromQuestionItemId(questionItemId?: string): string | null {
  if (!questionItemId || !questionItemId.trim().startsWith('[')) return null;
  try {
    const parsed = JSON.parse(questionItemId.trim()) as unknown;
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[1] === 'string' && parsed[1].trim()) {
      return parsed[1].trim();
    }
  } catch {
    // ignore malformed composite id
  }
  return null;
}

export function formatCodexAsyncQuestionReply(
  callId: string | undefined,
  questions: readonly InteractiveQuestionItem[],
  answersByIndex: ReadonlyArray<{
    index: number;
    question: string;
    answers: string[];
    isSecret?: boolean;
  }>,
  options?: { redactSecrets?: boolean },
): string {
  const entries: Array<{
    questionItemId?: string;
    question: string;
    answer: string;
    isSecret?: boolean;
  }> = [];
  questions.forEach((q, idx) => {
    const row = answersByIndex.find((r) => r.index === idx);
    const ans = (row?.answers ?? []).map((x) => x.trim()).filter(Boolean).join('、');
    if (!ans) return;
    const isSecret = Boolean(q.isSecret || row?.isSecret);
    const questionItemId =
      q.id || (callId ? JSON.stringify(['request_user_input_async', callId, idx]) : undefined);
    entries.push({
      ...(questionItemId ? { questionItemId } : {}),
      question: q.question,
      answer: isSecret && options?.redactSecrets ? '••••••' : ans,
      ...(isSecret ? { isSecret: true } : {}),
    });
  });
  return `<send_user_message_question_reply>\n${JSON.stringify(entries)}\n</send_user_message_question_reply>`;
}

export interface ParsedClientQuestionReply {
  answers: ToolQuestionAnswerItem[];
  callIds: string[];
  displayText: string;
}

export function parseCodexQuestionReplyDisplay(rawText: string): ParsedClientQuestionReply | null {
  if (!rawText || !/<send_user_message_question_reply\b/i.test(rawText)) return null;
  const match = rawText.match(
    /<send_user_message_question_reply\b[^>]*>([\s\S]*?)<\/send_user_message_question_reply>/i,
  );
  if (!match || match.index === undefined) return null;
  const inner = match[1].trim();
  if (!inner) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(inner);
  } catch {
    return null;
  }
  const rawArr = Array.isArray(parsed) ? parsed : [parsed];
  const answers: ToolQuestionAnswerItem[] = [];
  const callIdSet = new Set<string>();
  for (const entry of rawArr) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const questionItemId =
      typeof o.questionItemId === 'string' && o.questionItemId.trim()
        ? o.questionItemId.trim()
        : undefined;
    const question =
      typeof o.question === 'string' && o.question.trim()
        ? o.question.trim()
        : typeof o.title === 'string' && o.title.trim()
          ? o.title.trim()
          : undefined;
    const answer =
      typeof o.answer === 'string'
        ? o.answer.trim()
        : Array.isArray(o.answer)
          ? o.answer.map((x) => String(x ?? '').trim()).filter(Boolean).join('、')
          : o.answer != null
            ? String(o.answer).trim()
            : '';
    if (!answer) continue;
    const isSecret = isSecretQuestion(o);
    if (questionItemId) {
      const cid = extractAsyncCallIdFromQuestionItemId(questionItemId);
      if (cid) callIdSet.add(cid);
    }
    answers.push({
      ...(questionItemId ? { questionItemId } : {}),
      ...(question ? { question } : {}),
      answer: isSecret ? '••••••' : answer,
      ...(isSecret ? { isSecret: true } : {}),
    });
  }
  if (answers.length === 0) return null;
  const prefix = rawText.slice(0, match.index).trim();
  const suffix = rawText.slice(match.index + match[0].length).trim();
  const parts: string[] = [];
  if (prefix) parts.push(prefix);
  if (answers.length === 1) {
    parts.push(`已回答提问：${answers[0]!.answer}`);
  } else {
    parts.push(`已回答提问：\n${answers.map((a, i) => `${i + 1}. ${a.answer}`).join('\n')}`);
  }
  if (suffix) parts.push(suffix);
  return {
    answers,
    callIds: Array.from(callIdSet),
    displayText: parts.join('\n\n').trim(),
  };
}

/**
 * Mirrors the server-side `user_question` decision-note redaction so the Web client can
 * converge approval receipts locally when detail refresh fails after a successful decision.
 */
export function redactQuestionDecisionNoteForLocal(
  note: string | undefined,
  rawInputJson: unknown,
): string | null {
  if (!note) return note ?? null;
  const questions = extractQuestionsFromApproval(rawInputJson) ?? [];
  const secretIndices = new Set<number>();
  const secretIds = new Set<string>();
  const secretLabels = new Set<string>();
  questions.forEach((q, idx) => {
    if (!q.isSecret) return;
    secretIndices.add(idx);
    if (q.id) secretIds.add(q.id);
    if (q.question) secretLabels.add(q.question);
    if (q.header) secretLabels.add(q.header);
  });
  const trimmed = note.trim();
  if (!trimmed) return note;
  if (!trimmed.startsWith('{')) return secretIndices.size > 0 ? '••••••' : note;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return secretIndices.size > 0 ? '••••••' : note;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return secretIndices.size > 0 ? '••••••' : note;
  }
  const obj = parsed as Record<string, unknown>;
  const clone: Record<string, unknown> = { ...obj };
  const rawSecrets = new Set<string>();
  let didRedact = false;
  const rememberSecret = (value: unknown) => {
    const s = String(value ?? '').trim();
    if (s && s !== '••••••') rawSecrets.add(s);
  };
  if (Array.isArray(clone.answersByIndex)) {
    clone.answersByIndex = clone.answersByIndex.map((entry, idx) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const item = { ...(entry as Record<string, unknown>) };
      const itemIndex = typeof item.index === 'number' ? item.index : idx;
      const itemId = typeof item.id === 'string' ? item.id : '';
      const itemLabel =
        typeof item.question === 'string'
          ? item.question
          : typeof item.header === 'string'
            ? item.header
            : '';
      const isSecret =
        isSecretQuestion(item) ||
        secretIndices.has(itemIndex) ||
        (itemId !== '' && secretIds.has(itemId)) ||
        (itemLabel !== '' && secretLabels.has(itemLabel));
      if (isSecret) {
        if (Array.isArray(item.answers)) {
          for (const ans of item.answers) rememberSecret(ans);
        } else {
          rememberSecret(item.answer);
        }
        const alreadyMasked =
          (item.answer === undefined || item.answer === '••••••') &&
          (!Array.isArray(item.answers) ||
            item.answers.every((ans) => String(ans ?? '').trim() === '••••••'));
        if (!alreadyMasked) didRedact = true;
        item.answers = ['••••••'];
        item.answer = '••••••';
        item.isSecret = true;
      }
      return item;
    });
  }
  if (
    clone.answersById &&
    typeof clone.answersById === 'object' &&
    !Array.isArray(clone.answersById)
  ) {
    const nextById: Record<string, unknown> = {
      ...(clone.answersById as Record<string, unknown>),
    };
    for (const key of Object.keys(nextById)) {
      const value = nextById[key];
      const values = Array.isArray(value) ? value : [value];
      const isSec =
        secretIds.has(key) ||
        values.some((v) => rawSecrets.has(String(v ?? '').trim()));
      if (!isSec) continue;
      for (const v of values) rememberSecret(v);
      nextById[key] = ['••••••'];
      didRedact = true;
    }
    clone.answersById = nextById;
  }
  if (clone.answers && typeof clone.answers === 'object' && !Array.isArray(clone.answers)) {
    const nextAnswers: Record<string, unknown> = {
      ...(clone.answers as Record<string, unknown>),
    };
    for (const key of Object.keys(nextAnswers)) {
      const value = nextAnswers[key];
      const rawVal = String(value ?? '').trim();
      if (secretLabels.has(key) || (rawVal !== '' && rawSecrets.has(rawVal))) {
        rememberSecret(value);
        nextAnswers[key] = '••••••';
        didRedact = true;
        continue;
      }
      if (typeof value === 'string' && rawSecrets.size > 0) {
        let replaced = value;
        for (const secret of rawSecrets) {
          replaced = replaced.split(secret).join('••••••');
        }
        if (replaced !== value) {
          nextAnswers[key] = replaced;
          didRedact = true;
        }
      }
    }
    clone.answers = nextAnswers;
  }
  if (typeof clone.summary === 'string') {
    let safeSummary = clone.summary;
    for (const secret of rawSecrets) {
      safeSummary = safeSummary.split(secret).join('••••••');
    }
    if (safeSummary !== clone.summary) {
      clone.summary = safeSummary;
      didRedact = true;
    }
  }
  return didRedact ? JSON.stringify(clone) : note;
}

const QUESTION_TOOL_NAMES = new Set([
  'askuserquestion', 'ask_user_question', 'ask_question', 'askuser', 'ask_user',
  'requestuserinput', 'request_user_input', 'item/tool/requestuserinput',
  'requestuserinputasync', 'request_user_input_async',
]);
const GENERIC_TOOL_NAMES = new Set(['', 'other', 'tool', 'tool_call', 'tool_result', 'tool_call_update']);
const EXECUTION_KINDS = new Set(['execute', 'command', 'commandexecution', 'command_execution']);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function normalizeToolName(value: unknown): string {
  return typeof value === 'string'
    ? value.trim().toLowerCase().replace(/^(?:mcp__codex_app__|codex_app[.:/]|default_api:)/, '')
    : '';
}

function readToolQuestions(raw: Record<string, unknown>, norm?: CanonicalToolEventPayload | null) {
  const params = asRecord(raw.params);
  const acpEnvelopes = [raw, params].flatMap((parent) => [asRecord(parent?.toolCall), asRecord(parent?.update)]);
  const envelopes = [raw, params, ...acpEnvelopes, asRecord(raw.item), asRecord(params?.item)]
    .filter((envelope) => envelope !== undefined);

  const names = envelopes.flatMap(({ toolName, tool_name, tool, name }) =>
    [toolName, tool_name, tool, name].map(normalizeToolName));
  const canonicalName = normalizeToolName(norm?.toolName);
  // ACP normalizers can use a display title or kind when the tool has no name.
  const inferredAcpName = acpEnvelopes.some((envelope) =>
    canonicalName === normalizeToolName(envelope?.title) || canonicalName === normalizeToolName(envelope?.kind));
  if (!inferredAcpName || QUESTION_TOOL_NAMES.has(canonicalName)) names.push(canonicalName);
  if (names.some((name) => !GENERIC_TOOL_NAMES.has(name) && !QUESTION_TOOL_NAMES.has(name))) return undefined;

  const isQuestion = names.some((name) => QUESTION_TOOL_NAMES.has(name)) || norm?.category === 'question' ||
    envelopes.some(({ method, category }) => normalizeToolName(method) === 'item/tool/requestuserinput' ||
      category === 'question' || category === 'user_question');
  const isExecution = EXECUTION_KINDS.has(normalizeToolName(norm?.category)) || envelopes.some(({ category, kind, type }) =>
    [category, kind, type].some((value) => EXECUTION_KINDS.has(normalizeToolName(value))));
  if (!isQuestion && isExecution) return undefined;

  const inputs = envelopes.flatMap((envelope) => [
    envelope, asRecord(envelope.input), asRecord(envelope.rawInput),
    asRecord(envelope.args), asRecord(envelope.arguments),
  ]).filter((input) => input !== undefined);

  let questions = parseQuestionsArray(norm?.questions);
  for (const input of inputs) {
    const original = parseQuestionsArray(input.questions);
    questions = questions ? inheritQuestionSensitivity(questions, original) : original;
  }
  if (!questions) return undefined;

  const delivery = norm?.questionDelivery ?? inputs.find(({ questionDelivery }) =>
    questionDelivery === 'async' || questionDelivery === 'blocking')?.questionDelivery;
  const isAsync =
    names.some((name) => name === 'request_user_input_async' || name === 'requestuserinputasync') ||
    inputs.some(({ isBlocking, is_blocking }) => isBlocking === false || is_blocking === false);
  const questionDelivery: StructuredToolExtraction['questionDelivery'] =
    delivery === 'async' || delivery === 'blocking' ? delivery : isAsync ? 'async' : undefined;
  return { questions, questionDelivery };
}

/** Extracts question items from Claude, Codex, and ACP approval payloads. */
export function extractQuestionsFromApproval(rawInputJson: unknown): InteractiveQuestionItem[] | null {
  const raw = asRecord(rawInputJson);
  return (raw && readToolQuestions(raw)?.questions) ?? null;
}

const EXPLICIT_Q_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:[-*+]\s+)?(?:\*\*)?(?:Q|Question|问题)\s*(\d{1,2})\s*(?:[.、:：)\]-]|\s)\s*(.+?)(?:\*\*)?\s*$/i;
const NUMBERED_BOLD_HEADING_RE = /^(?:#{1,4}\s*)?(\d{1,2})\s*[.、)]\s*\*\*(.+?)\*\*\s*(.*)$/;
const BULLET_TAGGED_OPT_RE =
  /^\s*[-*+•]\s+(?:\*\*|`)?([A-H])(?:\*\*|`)?\s*([（(][^）)\n]{1,16}[）)])\s*(?:[.、:：)\]-]\s*)?(.+)$/;
const BULLET_PLAIN_OPT_RE =
  /^\s*[-*+•]\s+(?:\*\*|`)?([A-H])(?:\*\*|`)?(?:\s*[.、:：)\]-]\s*|\s+)(.+)$/;
const PUNCTUATED_OPT_RE =
  /^\s*(?:\*\*|`)?([A-H])(?:\*\*|`)?(?:\s*([（(][^）)\n]{1,16}[）)]))?\s*[.、:：)]\s+(.+)$/;
const LEADING_TAG_RE =
  /^([（(](?:建议|推荐|默认|recommended|default)[^）)\n]{0,10}[）)])\s*(?:[.、:：)\]-]\s*)?(.+)$/i;
const BINARY_CHOICE_RE =
  /([^。！？!?\n，,]{1,24})\s*[，,]\s*还是\s*([^。！？!?\n]{1,24})[？?]/;

function stripMarkdownDecorators(text: string): string {
  return text
    .replace(/^#+\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

function findCleanClauseSplit(body: string): { head: string; tail?: string } {
  const separators = ['。', '，', '；', '. ', ' — ', ' - '];
  let inBacktick = false;
  let parenDepth = 0;
  let quoteDepth = 0;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === '`') {
      inBacktick = !inBacktick;
      continue;
    }
    if (ch === '(' || ch === '（') {
      parenDepth++;
      continue;
    }
    if ((ch === ')' || ch === '）') && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (ch === '“') {
      quoteDepth++;
      continue;
    }
    if (ch === '”' && quoteDepth > 0) {
      quoteDepth--;
      continue;
    }
    if (inBacktick || parenDepth > 0 || quoteDepth > 0) continue;

    if (i < 2) continue;
    if (i > 34) break;

    for (const sep of separators) {
      if (body.startsWith(sep, i)) {
        const head = body.slice(0, i).trim();
        const tail = body.slice(i + sep.length).trim();
        if (head.length >= 2 && tail.length >= 2) {
          return { head, tail };
        }
      }
    }
  }
  return { head: body };
}

interface ParsedOptionLine {
  letter: string;
  option: ToolQuestionOption;
}

function parseLetterOptionLine(line: string): ParsedOptionLine | null {
  let letter = '';
  let tag = '';
  let rawBody = '';

  const mTagged = line.match(BULLET_TAGGED_OPT_RE);
  if (mTagged) {
    letter = mTagged[1]!.toUpperCase();
    tag = mTagged[2]!.trim();
    rawBody = mTagged[3]!.trim();
  } else {
    const mPlain = line.match(BULLET_PLAIN_OPT_RE);
    if (mPlain) {
      letter = mPlain[1]!.toUpperCase();
      rawBody = mPlain[2]!.trim();
    } else {
      const mPunct = line.match(PUNCTUATED_OPT_RE);
      if (!mPunct) return null;
      letter = mPunct[1]!.toUpperCase();
      tag = (mPunct[2] ?? '').trim();
      rawBody = mPunct[3]!.trim();
    }
  }

  if (!rawBody) return null;
  if (!tag) {
    const leadTag = rawBody.match(LEADING_TAG_RE);
    if (leadTag) {
      tag = leadTag[1]!.trim();
      rawBody = leadTag[2]!.trim();
    }
  }

  const cleanedBody = rawBody.replace(/^\*\*|\*\*$/g, '').trim();
  if (!cleanedBody) return null;

  const { head, tail } = findCleanClauseSplit(cleanedBody);
  const label = `${letter}${tag} · ${head}`;
  return {
    letter,
    option: tail ? { label, description: tail } : { label },
  };
}

function extractSequentialOptions(lines: string[]): ToolQuestionOption[] {
  let best: ToolQuestionOption[] = [];
  let current: ToolQuestionOption[] = [];

  for (const line of lines) {
    const parsed = parseLetterOptionLine(line);
    if (parsed) {
      const expectedLetter = String.fromCharCode(65 + current.length);
      if (parsed.letter === expectedLetter) {
        current.push(parsed.option);
        if (current.length > best.length) best = [...current];
      } else if (parsed.letter === 'A') {
        current = [parsed.option];
      } else {
        current = [];
      }
    } else if (line.trim() !== '' && current.length > 0) {
      // Non-option text ended this option block
      current = [];
    }
  }

  return best.length >= 2 ? best : [];
}

function extractBinaryOptionsFromPrompt(text: string): ToolQuestionOption[] {
  const m = text.match(BINARY_CHOICE_RE);
  if (!m) return [];
  const clean1 = m[1]!
    .trim()
    .replace(/^(?:你希望|你要|你想要|你想|要我|需要我|是否|应该|直接|先|你是|是)\s*/, '')
    .replace(/[，,、:：]+$/, '')
    .trim();
  const clean2 = m[2]!.trim().replace(/[？?。！!，,]+$/, '').trim();
  if (!clean1 || !clean2 || clean1.length > 22 || clean2.length > 22) return [];
  return [{ label: clean1 }, { label: clean2 }];
}

/**
 * Extracts interactive multiple-choice questionnaires from plain Markdown assistant
 * replies (e.g., when headless CLIs like `droid exec --output-format acp` lack a native
 * `AskUser` tool and output structured `Q1..Qn` + `A/B/C` option lists).
 *
 * Guarded against false positives: returns `null` unless at least one question contains
 * >= 2 sequential lettered options starting at `A` (`A`, `B`, ...), and ignores fenced code.
 */
export function extractMarkdownQuestions(markdownText: string): InteractiveQuestionItem[] | null {
  if (!markdownText || markdownText.trim().length < 12) return null;

  const stripped = markdownText.replace(/```[\s\S]*?```/g, '\n\n');
  const lines = stripped.replace(/\r\n/g, '\n').split('\n');

  interface RawSection {
    header: string;
    title: string;
    explicitQ: boolean;
    bodyLines: string[];
  }

  const sections: RawSection[] = [];
  let current: RawSection | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const explicitMatch = trimmed.match(EXPLICIT_Q_HEADING_RE);
    if (explicitMatch) {
      if (current) sections.push(current);
      current = {
        header: `Q${explicitMatch[1]!}`,
        title: stripMarkdownDecorators(explicitMatch[2]!),
        explicitQ: true,
        bodyLines: [],
      };
      continue;
    }
    const numberedMatch = trimmed.match(NUMBERED_BOLD_HEADING_RE);
    if (numberedMatch) {
      if (current) sections.push(current);
      const rest = numberedMatch[3]?.trim() ?? '';
      current = {
        header: `Q${numberedMatch[1]!}`,
        title: stripMarkdownDecorators(numberedMatch[2]!),
        explicitQ: false,
        bodyLines: rest ? [rest] : [],
      };
      continue;
    }
    if (current) {
      current.bodyLines.push(line);
    }
  }
  if (current) sections.push(current);

  if (sections.length > 0) {
    const parsedSections = sections.map((sec) => {
      const letterOpts = extractSequentialOptions(sec.bodyLines);
      return { sec, letterOpts };
    });

    const hasAnyLetteredSection = parsedSections.some((p) => p.letterOpts.length >= 2);
    if (hasAnyLetteredSection) {
      const result: InteractiveQuestionItem[] = [];
      for (const { sec, letterOpts } of parsedSections) {
        if (letterOpts.length >= 2) {
          result.push({
            id: sec.header.toLowerCase(),
            header: sec.header,
            question: sec.title,
            options: letterOpts,
          });
        } else if (sec.explicitQ) {
          // Include trailing open/binary explicit Qn items (e.g. Q8 in a Q1..Q8 questionnaire)
          const nonEmptyBody = sec.bodyLines
            .map((l) => stripMarkdownDecorators(l))
            .filter(Boolean)
            .join(' ');
          const binaryOpts = extractBinaryOptionsFromPrompt(nonEmptyBody || sec.title);
          const promptText =
            nonEmptyBody && nonEmptyBody.length <= 160
              ? `${sec.title} — ${nonEmptyBody}`
              : sec.title;
          result.push({
            id: sec.header.toLowerCase(),
            header: sec.header,
            question: promptText,
            options: binaryOpts,
          });
        }
      }
      if (result.length > 0) return result;
    }
  }

  // Single-question fallback: a question/prompt line immediately preceding sequential A/B options
  const singleOpts: ToolQuestionOption[] = [];
  let firstOptLineIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseLetterOptionLine(lines[i]!);
    if (parsed) {
      const expected = String.fromCharCode(65 + singleOpts.length);
      if (parsed.letter === expected) {
        if (singleOpts.length === 0) firstOptLineIdx = i;
        singleOpts.push(parsed.option);
      } else if (parsed.letter === 'A' && singleOpts.length < 2) {
        singleOpts.length = 0;
        firstOptLineIdx = i;
        singleOpts.push(parsed.option);
      } else if (singleOpts.length >= 2) {
        break;
      } else {
        singleOpts.length = 0;
        firstOptLineIdx = -1;
      }
    } else if (lines[i]!.trim() !== '' && singleOpts.length >= 2) {
      break;
    } else if (lines[i]!.trim() !== '' && singleOpts.length > 0) {
      singleOpts.length = 0;
      firstOptLineIdx = -1;
    }
  }

  if (singleOpts.length >= 2 && firstOptLineIdx > 0) {
    let promptLine = '';
    for (let i = firstOptLineIdx - 1; i >= 0; i--) {
      const t = stripMarkdownDecorators(lines[i]!);
      if (t) {
        promptLine = t;
        break;
      }
    }
    if (
      promptLine &&
      (/[?？:：]$/.test(promptLine) ||
        /(?:请选择|请确认|选择|确认|方案|建议|哪一种|哪个|which|prefer|choose)/i.test(promptLine))
    ) {
      return [
        {
          id: 'q1',
          question: promptLine,
          options: singleOpts,
        },
      ];
    }
  }

  return null;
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
  if (
    lower === 'edit' ||
    lower === 'str_replace' ||
    lower === 'replace_file_content' ||
    lower === 'edit_file'
  ) {
    const editsArr = inp.Edits ?? inp.edits;
    if (Array.isArray(editsArr) && editsArr.length > 0) {
      let add = 0;
      let del = 0;
      for (const ed of editsArr) {
        if (!ed || typeof ed !== 'object') continue;
        const e = ed as Record<string, unknown>;
        const rep = typeof e.Replacement === 'string' ? e.Replacement : typeof e.new_string === 'string' ? e.new_string : '';
        const tgt = typeof e.Target === 'string' ? e.Target : typeof e.old_string === 'string' ? e.old_string : '';
        if (rep) add += countNonEmptyLines(rep);
        if (tgt) del += countNonEmptyLines(tgt);
      }
      if (add > 0 || del > 0) return { additions: add, deletions: del };
    }
    const oldStr =
      typeof inp.old_string === 'string'
        ? inp.old_string
        : typeof inp.Target === 'string'
          ? inp.Target
          : typeof inp.TargetContent === 'string'
            ? inp.TargetContent
            : '';
    const newStr =
      typeof inp.new_string === 'string'
        ? inp.new_string
        : typeof inp.Replacement === 'string'
          ? inp.Replacement
          : typeof inp.ReplacementContent === 'string'
            ? inp.ReplacementContent
            : '';
    if (oldStr || newStr) {
      return {
        additions: newStr ? countNonEmptyLines(newStr) : 0,
        deletions: oldStr ? countNonEmptyLines(oldStr) : 0,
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
  if (lower === 'write' || lower === 'write_to_file' || lower === 'write_file') {
    const content =
      typeof inp.content === 'string'
        ? inp.content
        : typeof inp.Content === 'string'
          ? inp.Content
          : typeof inp.CodeContent === 'string'
            ? inp.CodeContent
            : '';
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

  // 1. Todo list (`TodoWrite`, Codex `update_plan` / `turn/plan/updated`, Antigravity `update_steps`)
  const todos =
    parseTodosArray(norm?.todos) ??
    parseTodosArray(raw.todos) ??
    parseTodosArray(raw.steps) ??
    parseTodosArray(rawInput.todos) ??
    parseTodosArray(rawInput.steps) ??
    parseTodosArray(rawInput.plan) ??
    parseTodosArray(raw.plan);

  if (todos && todos.length > 0) {
    return { kind: 'todo', todos, additions, deletions };
  }

  // 2. AskUserQuestion / Codex request_user_input(_async)
  const questionInput = readToolQuestions(raw, norm);
  if (questionInput) {
    const { questions, questionDelivery } = questionInput;
    const resolvedAnswers =
      parseQuestionAnswersArray(norm?.questionAnswers) ??
      parseQuestionAnswersArray(raw.questionAnswers);
    return {
      kind: 'question',
      questions,
      ...(questionDelivery ? { questionDelivery } : {}),
      ...(resolvedAnswers ? { resolvedAnswers: resolvedAnswers.map((a) => maskQuestionAnswer(questions, a)) } : {}),
      additions,
      deletions,
    };
  }

  // 3. Proposed Plan (`ExitPlanMode` / `exit_plan_mode` / `planMarkdown`)
  const planMarkdownRaw =
    typeof norm?.planMarkdown === 'string' && norm.planMarkdown.trim()
      ? norm.planMarkdown.trim()
      : typeof raw.planMarkdown === 'string' && raw.planMarkdown.trim()
        ? raw.planMarkdown.trim()
        : (toolLower === 'exitplanmode' ||
              toolLower === 'exit_plan_mode' ||
              toolLower === 'proposedplan' ||
              toolLower === 'submit_plan') &&
            typeof rawInput.plan === 'string' &&
            rawInput.plan.trim()
          ? rawInput.plan.trim()
          : undefined;

  if (planMarkdownRaw) {
    return { kind: 'plan', planMarkdown: planMarkdownRaw, additions, deletions };
  }

  return { kind: null, additions, deletions };
}
