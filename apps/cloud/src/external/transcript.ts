import {
  isPermissionLevel,
  type CanonicalToolEventPayload,
  type PermissionLevel,
  type QuotaSnapshotItem,
  type ToolQuestionAnswerItem,
  type ToolQuestionItem,
  type ToolQuestionOption,
} from '@cc-agent/protocol';

export const TRANSCRIPT_PARSER_VERSION = 9;

export interface ExternalPreviewImage {
  mimeType: string;
  dataUrl: string;
}

export interface ExternalPreviewMessage {
  id?: string;
  role: 'user' | 'assistant' | 'tool' | 'system' | 'reasoning';
  text: string;
  phase?: 'commentary' | 'final_answer';
  timestamp?: string;
  endTimestamp?: string;
  images?: ExternalPreviewImage[];
  toolMeta?: CanonicalToolEventPayload;
}

export interface ExternalContextMeta {
  hasAgentsMd?: boolean;
  hasClaudeMd?: boolean;
  shell?: string;
  detectedModel?: string;
  modelProvider?: string;
  detectedEffort?: string;
  detectedPermissionLevel?: PermissionLevel;
  isSubagent?: boolean;
  parentThreadId?: string;
  agentNickname?: string;
}

export function inferCodexPermissionLevel(payload: Record<string, unknown>): PermissionLevel | undefined {
  const rawSandbox = payload.sandbox_policy ?? payload.sandboxPolicy ?? payload.sandbox;
  let sandboxType = '';
  if (typeof rawSandbox === 'string') {
    sandboxType = rawSandbox.trim().toLowerCase();
  } else if (rawSandbox && typeof rawSandbox === 'object' && !Array.isArray(rawSandbox)) {
    const obj = rawSandbox as Record<string, unknown>;
    if (typeof obj.type === 'string') sandboxType = obj.type.trim().toLowerCase();
    else if (typeof obj.mode === 'string') sandboxType = obj.mode.trim().toLowerCase();
  }
  const rawApproval = payload.approval_policy ?? payload.approvalPolicy;
  const approvalPolicy =
    typeof rawApproval === 'string' ? rawApproval.trim().toLowerCase() : '';

  if (
    sandboxType === 'danger-full-access' ||
    sandboxType === 'dangerfullaccess' ||
    sandboxType === 'danger_full_access'
  ) {
    return approvalPolicy === 'untrusted' ? 'approve_writes' : 'full_auto';
  }
  if (sandboxType === 'read-only' || sandboxType === 'readonly' || sandboxType === 'read_only') {
    return 'read_only';
  }
  if (approvalPolicy === 'untrusted' || approvalPolicy === 'unless-trusted') {
    return 'approve_writes';
  }
  if (
    sandboxType === 'workspace-write' ||
    sandboxType === 'workspacewrite' ||
    sandboxType === 'workspace_write' ||
    approvalPolicy === 'on-request' ||
    approvalPolicy === 'on_request' ||
    approvalPolicy === 'never'
  ) {
    return sandboxType === '' && approvalPolicy === 'never' ? 'full_auto' : 'auto_in_worktree';
  }
  return undefined;
}

export function inferClaudePermissionLevel(rawMode: unknown): PermissionLevel | undefined {
  if (typeof rawMode !== 'string') return undefined;
  const mode = rawMode.trim().toLowerCase();
  if (!mode) return undefined;
  if (mode === 'bypasspermissions' || mode === 'bypass_permissions' || mode === 'dangerously-skip-permissions') {
    return 'full_auto';
  }
  if (mode === 'plan' || mode === 'read-only' || mode === 'readonly') {
    return 'read_only';
  }
  if (mode === 'manual' || mode === 'approve_writes') {
    return 'approve_writes';
  }
  if (mode === 'auto' || mode === 'acceptedits' || mode === 'accept_edits' || mode === 'dontask') {
    return 'auto_in_worktree';
  }
  return undefined;
}

export function inferDroidPermissionLevel(
  rawMode: unknown,
  skipPermissionsUnsafe?: unknown,
): PermissionLevel | undefined {
  if (skipPermissionsUnsafe === true) return 'full_auto';
  if (typeof rawMode !== 'string') return undefined;
  const mode = rawMode.trim().toLowerCase();
  if (!mode) return undefined;
  if (mode === 'auto-high' || mode === 'high' || mode === 'skip-permissions-unsafe' || mode === 'full_auto') {
    return 'full_auto';
  }
  if (mode === 'auto-medium' || mode === 'medium' || mode === 'auto-low' || mode === 'low' || mode === 'auto') {
    return 'auto_in_worktree';
  }
  if (mode === 'spec' || mode === 'read-only' || mode === 'readonly' || mode === 'read_only') {
    return 'read_only';
  }
  if (mode === 'normal' || mode === 'off' || mode === 'default') {
    return 'approve_writes';
  }
  return undefined;
}

/**
 * Merges two ExternalContextMeta snapshots while preserving previously detected non-empty
 * metadata whenever a newer tail slice omits opening/turn_context records.
 */
export function mergeExternalContextMeta(
  prev?: ExternalContextMeta | null,
  next?: ExternalContextMeta | null,
): ExternalContextMeta {
  const out: ExternalContextMeta = { ...(prev ?? {}) };
  if (!next) return out;
  if (next.hasAgentsMd) out.hasAgentsMd = true;
  if (next.hasClaudeMd) out.hasClaudeMd = true;
  if (typeof next.shell === 'string' && next.shell.trim()) out.shell = next.shell.trim();
  if (typeof next.detectedModel === 'string' && next.detectedModel.trim()) {
    out.detectedModel = next.detectedModel.trim();
  }
  if (next.modelProvider !== undefined) out.modelProvider = next.modelProvider;
  if (typeof next.detectedEffort === 'string' && next.detectedEffort.trim()) {
    out.detectedEffort = next.detectedEffort.trim();
  }
  if (next.detectedPermissionLevel && isPermissionLevel(next.detectedPermissionLevel)) {
    out.detectedPermissionLevel = next.detectedPermissionLevel;
  }
  if (next.isSubagent) out.isSubagent = true;
  if (typeof next.parentThreadId === 'string' && next.parentThreadId.trim()) {
    out.parentThreadId = next.parentThreadId.trim();
  }
  if (typeof next.agentNickname === 'string' && next.agentNickname.trim()) {
    out.agentNickname = next.agentNickname.trim();
  }
  return out;
}

const CODEX_SUBAGENT_SOURCE_STRINGS = new Set([
  'subagent',
  'sub_agent',
  'internal',
  'memory_consolidation',
  'guardian',
  'compact',
  'review',
]);

const CODEX_SUBAGENT_SOURCE_KEYS = new Set([
  'subagent',
  'sub_agent',
  'internal',
  'thread_spawn',
  'threadspawn',
]);

export function applyCodexSessionMetaSubagent(
  payload: Record<string, unknown>,
  contextMeta: ExternalContextMeta,
): boolean {
  let isSub = false;

  const pickNonEmpty = (...vals: unknown[]): string | undefined => {
    for (const v of vals) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return undefined;
  };

  const parentDirect = pickNonEmpty(payload.parent_thread_id, payload.parentThreadId);
  if (parentDirect) {
    isSub = true;
    contextMeta.parentThreadId = parentDirect;
  }

  const nickDirect = pickNonEmpty(payload.agent_nickname, payload.agentNickname);
  if (nickDirect) {
    isSub = true;
    contextMeta.agentNickname = nickDirect;
  }

  if (
    payload.is_subagent === true ||
    payload.isSubagent === true ||
    Boolean(pickNonEmpty(payload.agent_role, payload.agentRole, payload.agent_path, payload.agentPath))
  ) {
    isSub = true;
  }

  const src = payload.source;
  if (typeof src === 'string') {
    if (CODEX_SUBAGENT_SOURCE_STRINGS.has(src.trim().toLowerCase())) {
      isSub = true;
    }
  } else if (src && typeof src === 'object' && !Array.isArray(src)) {
    const srcObj = src as Record<string, unknown>;
    for (const [k, val] of Object.entries(srcObj)) {
      const low = k.trim().toLowerCase();
      if (!CODEX_SUBAGENT_SOURCE_KEYS.has(low)) continue;
      isSub = true;
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const inner = val as Record<string, unknown>;
        const spawn =
          inner.thread_spawn && typeof inner.thread_spawn === 'object' && !Array.isArray(inner.thread_spawn)
            ? (inner.thread_spawn as Record<string, unknown>)
            : inner.threadSpawn && typeof inner.threadSpawn === 'object' && !Array.isArray(inner.threadSpawn)
              ? (inner.threadSpawn as Record<string, unknown>)
              : inner;
        const pId = pickNonEmpty(spawn.parent_thread_id, spawn.parentThreadId);
        if (pId && !contextMeta.parentThreadId) contextMeta.parentThreadId = pId;
        const nick = pickNonEmpty(spawn.agent_nickname, spawn.agentNickname);
        if (nick && !contextMeta.agentNickname) contextMeta.agentNickname = nick;
      }
    }
  }

  if (isSub) {
    contextMeta.isSubagent = true;
  }
  return isSub;
}

export interface ParsedTranscript {
  messages: ExternalPreviewMessage[];
  inferredTitle?: string;
  inferredCwd?: string;
  contextMeta: ExternalContextMeta;
}

export function redactSecrets(input: string): string {
  if (!input) return input;
  return input
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bAIza[A-Za-z0-9_-]{25,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(
      /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password)\s*[:=]\s*["']?[A-Za-z0-9._+/=-]{16,}["']?/gi,
      '$1=[REDACTED]',
    );
}

/**
 * Stricter redaction applied to portable handoff documents per `mattpocock/skills@handoff`
 * (redacts API keys, passwords, DB connection credentials, and email PII).
 */
export function redactHandoffSensitive(input: string): string {
  if (!input) return input;
  return redactSecrets(input)
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^:\s/@]+:)([^@\s]+)(@)/gi, '$1[REDACTED]$3')
    .replace(
      /\b(password|passwd|pwd|api[_-]?key|apikey|secret|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)\s*[:=]\s*["']?([^\s'",;]{4,})["']?/gi,
      '$1=[REDACTED]',
    )
    .replace(
      /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g,
      '$1***@$2',
    );
}

const BOOTSTRAP_XML_TAGS = [
  'app-context',
  'multi_agent_role',
  'multi_agent_mode',
  'codex_apps_client_time_context',
  'codex_apps_open_page_instructions',
  'external_codex_apps_open_page',
  'environment_context',
  'codex_internal_context',
  'collaboration_mode',
  'permissions instructions',
  'permission_profile',
  'skills_instructions',
  'INSTRUCTIONS',
  'user_instructions',
  'system-reminder',
  'system-notification',
  'coding_guidelines',
  'local-command-caveat',
  'local-command-stdout',
  'command-name',
  'command-message',
  'command-args',
  'ide_opened_file',
  'ide_selection',
  'oai-mem-citation',
];

const BOOTSTRAP_XML_BLOCK_RES = BOOTSTRAP_XML_TAGS.map((tag) => {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, 'gi');
});

const UNCLOSED_BOOTSTRAP_TAG_RES = BOOTSTRAP_XML_TAGS.map((tag) => {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*$`, 'i');
});

export function stripWrapperTags(raw: string): string {
  let out = raw;
  for (const re of BOOTSTRAP_XML_BLOCK_RES) {
    out = out.replace(re, ' ');
  }
  return out
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTitleCandidate(raw: string): string {
  const cleaned = stripWrapperTags(raw);
  if (!cleaned) return '';
  if (
    /^(?:Caveat:|# AGENTS\.md instructions|You are Codex,\s+an agent based on|\[工具调用\]|\[工具结果\])/i.test(
      cleaned,
    )
  ) {
    return '';
  }
  const redacted = redactSecrets(cleaned);
  return redacted.length > 100 ? `${redacted.slice(0, 100)}…` : redacted;
}

/**
 * Unwraps Codex multi-agent subagent `<codex_delegation>` envelopes into clean,
 * human-readable delegated user prompts rather than raw XML tool output capsules.
 */
export function extractCodexDelegation(
  raw: string,
): { prompt: string; sourceThreadId?: string; formatted: string } | null {
  if (!raw || !/<codex_delegation\b/i.test(raw)) return null;
  const blockMatch = raw.match(/<codex_delegation\b[^>]*>([\s\S]*?)(?:<\/codex_delegation>|$)/i);
  if (!blockMatch) return null;
  const inner = blockMatch[1];
  const srcMatch = inner.match(/<source_thread_id>\s*([^<\s]+)\s*<\/source_thread_id>/i);
  const sourceThreadId = srcMatch?.[1]?.trim() || undefined;
  const inputMatch = inner.match(/<input>([\s\S]*?)(?:<\/input>|$)/i);
  const prompt = (inputMatch ? inputMatch[1] : inner.replace(/<source_thread_id>[\s\S]*?<\/source_thread_id>/i, ''))
    .trim();
  if (!prompt) return null;
  const header = sourceThreadId
    ? `> **主控委托任务** · 源会话 \`${sourceThreadId.slice(0, 8)}\``
    : '> **主控委托任务**';
  return {
    prompt,
    sourceThreadId,
    formatted: `${header}\n\n${redactSecrets(prompt)}`,
  };
}

function stripMarkdownLinksForSummary(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseCodexQuestionItems(
  raw: unknown,
  asyncCallId?: string,
): ToolQuestionItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: ToolQuestionItem[] = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const entry = raw[idx];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawQuestion = String(obj.question ?? obj.prompt ?? obj.title ?? obj.text ?? '').trim();
    if (!rawQuestion) continue;
    const options: ToolQuestionOption[] = [];
    if (Array.isArray(obj.options)) {
      for (const opt of obj.options) {
        if (typeof opt === 'string' && opt.trim()) {
          options.push({ label: redactSecrets(opt.trim()) });
        } else if (opt && typeof opt === 'object' && !Array.isArray(opt)) {
          const o = opt as Record<string, unknown>;
          const label = String(o.label ?? o.title ?? o.value ?? '').trim();
          if (!label) continue;
          const desc =
            typeof o.description === 'string' && o.description.trim()
              ? redactSecrets(o.description.trim())
              : undefined;
          options.push(desc ? { label: redactSecrets(label), description: desc } : { label: redactSecrets(label) });
        }
      }
    }
    const rawId = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;
    const id = rawId ?? (asyncCallId ? JSON.stringify(['request_user_input_async', asyncCallId, idx]) : undefined);
    const header =
      typeof obj.header === 'string' && obj.header.trim() ? redactSecrets(obj.header.trim()) : undefined;
    const multiSelect =
      typeof obj.multiSelect === 'boolean'
        ? obj.multiSelect
        : typeof obj.multi_select === 'boolean'
          ? obj.multi_select
          : typeof obj.is_multi_select === 'boolean'
            ? obj.is_multi_select
            : undefined;
    const isOther =
      typeof obj.isOther === 'boolean'
        ? obj.isOther
        : typeof obj.is_other === 'boolean'
          ? obj.is_other
          : undefined;
    const isSecret =
      typeof obj.isSecret === 'boolean'
        ? obj.isSecret
        : typeof obj.is_secret === 'boolean'
          ? obj.is_secret
          : undefined;

    items.push({
      ...(id ? { id } : {}),
      question: redactSecrets(rawQuestion),
      ...(header ? { header } : {}),
      ...(multiSelect !== undefined ? { multiSelect } : {}),
      ...(isOther !== undefined ? { isOther } : {}),
      ...(isSecret !== undefined ? { isSecret } : {}),
      options,
    });
  }
  return items.length > 0 ? items : undefined;
}

export function extractAsyncCallIdFromQuestionItemId(questionItemId?: string): string | null {
  if (!questionItemId || !questionItemId.trim()) return null;
  const trimmed = questionItemId.trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[1] === 'string' && parsed[1].trim()) {
      return parsed[1].trim();
    }
  } catch {
    // ignore malformed id
  }
  return null;
}

export interface ParsedCodexQuestionReply {
  answers: ToolQuestionAnswerItem[];
  callIds: string[];
  formattedText: string;
  prefixText: string;
  suffixText: string;
}

function formatQuestionReplyText(
  answers: ToolQuestionAnswerItem[],
  prefixText: string,
  suffixText: string,
): string {
  const parts: string[] = [];
  if (prefixText) parts.push(prefixText);
  if (answers.length === 1) {
    parts.push(`已回答提问：${answers[0]!.answer}`);
  } else if (answers.length > 1) {
    parts.push(`已回答提问：\n${answers.map((a, i) => `${i + 1}. ${a.answer}`).join('\n')}`);
  }
  if (suffixText) parts.push(suffixText);
  return parts.join('\n\n').trim();
}

export function parseCodexQuestionReplyTag(rawText: string): ParsedCodexQuestionReply | null {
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
        : typeof o.question_item_id === 'string' && o.question_item_id.trim()
          ? o.question_item_id.trim()
          : undefined;
    const question =
      typeof o.question === 'string' && o.question.trim()
        ? redactSecrets(o.question.trim())
        : typeof o.title === 'string' && o.title.trim()
          ? redactSecrets(o.title.trim())
          : undefined;
    let answer = '';
    if (typeof o.answer === 'string') {
      answer = o.answer.trim();
    } else if (Array.isArray(o.answer)) {
      answer = o.answer.map((x) => String(x ?? '').trim()).filter(Boolean).join('、');
    } else if (o.answer !== undefined && o.answer !== null) {
      answer = String(o.answer).trim();
    }
    if (!answer) continue;
    const isSecret = o.isSecret === true || o.is_secret === true;
    const safeAnswer = isSecret ? '••••••' : redactSecrets(answer);
    if (questionItemId) {
      const cid = extractAsyncCallIdFromQuestionItemId(questionItemId);
      if (cid) callIdSet.add(cid);
    }
    answers.push({
      ...(questionItemId ? { questionItemId } : {}),
      ...(question ? { question } : {}),
      answer: safeAnswer,
      ...(isSecret ? { isSecret: true } : {}),
    });
  }
  if (answers.length === 0) return null;
  const prefixText = rawText.slice(0, match.index).trim();
  const suffixText = rawText.slice(match.index + match[0].length).trim();
  return {
    answers,
    callIds: Array.from(callIdSet),
    prefixText,
    suffixText,
    formattedText: formatQuestionReplyText(answers, prefixText, suffixText),
  };
}

function extractQuestionAnswersFromToolOutput(
  rawOutput: string,
  questions?: ToolQuestionItem[],
): { isAcceptedAck: boolean; answers?: ToolQuestionAnswerItem[] } {
  const trimmed = rawOutput.trim();
  if (!trimmed || !trimmed.startsWith('{')) return { isAcceptedAck: false };
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed.accepted === true && !parsed.answers) {
      return { isAcceptedAck: true };
    }
    if (parsed.answers && typeof parsed.answers === 'object' && !Array.isArray(parsed.answers)) {
      const answersObj = parsed.answers as Record<string, unknown>;
      const qById = new Map<string, ToolQuestionItem>();
      const qByText = new Map<string, ToolQuestionItem>();
      for (const q of questions ?? []) {
        if (q.id) qById.set(q.id, q);
        if (q.question) qByText.set(q.question, q);
      }
      const extracted: ToolQuestionAnswerItem[] = [];
      for (const [key, val] of Object.entries(answersObj)) {
        let vals: string[] = [];
        if (typeof val === 'string' && val.trim()) {
          vals = [val.trim()];
        } else if (Array.isArray(val)) {
          vals = val.map((x) => String(x ?? '').trim()).filter(Boolean);
        } else if (val && typeof val === 'object' && !Array.isArray(val)) {
          const inner = (val as Record<string, unknown>).answers;
          if (Array.isArray(inner)) {
            vals = inner.map((x) => String(x ?? '').trim()).filter(Boolean);
          } else if (typeof inner === 'string' && inner.trim()) {
            vals = [inner.trim()];
          }
        }
        if (vals.length === 0) continue;
        const matchedQ = qById.get(key) ?? qByText.get(key);
        const isSecret = Boolean(matchedQ?.isSecret);
        extracted.push({
          ...(matchedQ?.id ? { questionItemId: matchedQ.id } : key ? { questionItemId: key } : {}),
          ...(matchedQ?.question ? { question: matchedQ.question } : {}),
          answer: isSecret ? '••••••' : redactSecrets(vals.join('、')),
          ...(isSecret ? { isSecret: true } : {}),
        });
      }
      if (extracted.length > 0) {
        return { isAcceptedAck: false, answers: extracted };
      }
    }
  } catch {
    // ignore non-JSON tool outputs
  }
  return { isAcceptedAck: false };
}

/**
 * Strips Codex JS REPL `exec` stdout wrapper noise and unescapes nested JSON
 * `{ chunk_id, output }` / `{ status: "fulfilled", value: { output } }` envelopes
 * into clean human-readable terminal text.
 */
export function cleanToolOutputPreview(raw: string): string {
  if (!raw) return '';
  let out = raw.replace(/\r\n/g, '\n').trim();
  // Strip Codex code-mode `exec` header boilerplate
  out = out.replace(/^Script completed\nWall time [\d.]+ seconds\nOutput:\n*/i, '').trim();
  // Collapse verbose truncation banner into compact one-liner
  out = out
    .replace(/^Warning:\s*truncated output\s*\(original token count:\s*\d+\)\n(?:Total output lines:\s*\d+\n)?/i, '')
    .trim();

  const lines = out.split('\n');
  const cleanedLines: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Skip noisy `Running summary updated.` MCP ack lines
    if (trimmed.startsWith('{') && trimmed.includes('Running summary updated.')) {
      continue;
    }
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.output === 'string' && parsed.output.trim()) {
          cleanedLines.push(parsed.output.replace(/\r\n/g, '\n').trim());
          continue;
        }
        if (
          parsed.value &&
          typeof parsed.value === 'object' &&
          typeof (parsed.value as Record<string, unknown>).output === 'string'
        ) {
          const valOut = String((parsed.value as Record<string, unknown>).output)
            .replace(/\r\n/g, '\n')
            .trim();
          if (valOut) {
            cleanedLines.push(valOut);
            continue;
          }
        }
      } catch {
        // Keep partial/truncated JSON line as-is
      }
    }
    cleanedLines.push(line);
  }
  return cleanedLines.join('\n').trim();
}

/**
 * Inspects a single text block from a user/assistant content array, extracts non-intrusive
 * workspace context metadata (AGENTS.md, CLAUDE.md, shell, cwd), and strips all underlying
 * LLM bootstrap prompt injection blocks BEFORE blocks are joined.
 */
export function sanitizeDialogueBlock(
  rawBlock: string,
  contextMeta: ExternalContextMeta,
  onCwd?: (cwd: string) => void,
): string {
  const trimmed = rawBlock.trim();
  if (!trimmed) return '';

  // Unwrap Codex subagent delegation XML if it arrived inside a dialogue block
  const delegated = extractCodexDelegation(trimmed);
  if (delegated) {
    return delegated.formatted;
  }

  // Extract lightweight header metadata before stripping tags
  if (/#\s*AGENTS\.md instructions\b/i.test(trimmed) || /<INSTRUCTIONS>/i.test(trimmed)) {
    contextMeta.hasAgentsMd = true;
  }
  if (/CLAUDE\.md/i.test(trimmed) && /<system-reminder>/i.test(trimmed)) {
    contextMeta.hasClaudeMd = true;
  }
  const envMatch = trimmed.match(/<environment_context>[\s\S]*?<\/environment_context>/i);
  if (envMatch) {
    const shellMatch = envMatch[0].match(/<shell>\s*([^<\s]+)\s*<\/shell>/i);
    if (shellMatch?.[1] && !contextMeta.shell) {
      contextMeta.shell = shellMatch[1].trim();
    }
    const cwdMatch = envMatch[0].match(/<cwd>\s*([^<]+?)\s*<\/cwd>/i);
    if (cwdMatch?.[1] && onCwd) {
      onCwd(cwdMatch[1].trim());
    }
  }

  // Drop whole-block base system prompt injections & untrusted folder startup notices
  if (/^You are Codex,\s+an agent based on\b/i.test(trimmed)) {
    return '';
  }
  if (/^Skipped AGENTS\.md and skills from an untrusted folder:/i.test(trimmed)) {
    const rest = trimmed
      .replace(/^Skipped AGENTS\.md and skills from an untrusted folder:[^\n]*(?:\n|$)/i, '')
      .trim();
    if (!rest) return '';
    return sanitizeDialogueBlock(rest, contextMeta, onCwd);
  }
  if (/^#\s*AGENTS\.md instructions\b/i.test(trimmed)) {
    // Strip the AGENTS.md wrapper + instructions block completely
    const afterInstructions = trimmed.replace(/^#\s*AGENTS\.md instructions[\s\S]*?(?:<\/INSTRUCTIONS>|$)/i, '').trim();
    if (!afterInstructions) return '';
    return sanitizeDialogueBlock(afterInstructions, contextMeta, onCwd);
  }

  let out = trimmed;
  for (const re of BOOTSTRAP_XML_BLOCK_RES) {
    out = out.replace(re, '');
  }
  // Handle truncated bootstrap blocks (e.g., from legacy 512KB head-truncated cache)
  for (const re of UNCLOSED_BOOTSTRAP_TAG_RES) {
    if (re.test(out)) {
      const stripped = out.replace(re, '').trim();
      out = stripped;
    }
  }

  // Strip standalone Caveat boilerplate from Claude local commands
  out = out.replace(/^Caveat:\s*The messages below were generated by the user while running local commands\.[^\n]*/i, '');
  out = out.replace(/^Skipped AGENTS\.md and skills from an untrusted folder:[^\n]*(?:\n|$)/i, '');
  return out.trim();
}

export function isBootstrapNoiseMessage(msg: { role?: string; text?: string; images?: unknown[] }): boolean {
  if (msg.images && msg.images.length > 0) return false;
  if (msg.role === 'system') return true;
  const text = (msg.text ?? '').trim();
  if (!text) return true;
  const dummyMeta: ExternalContextMeta = {};
  return sanitizeDialogueBlock(text, dummyMeta) === '';
}

export function sanitizeCachedMessages(
  messages: ExternalPreviewMessage[],
): { messages: ExternalPreviewMessage[]; contextMeta: ExternalContextMeta } {
  const contextMeta: ExternalContextMeta = {};
  const cleaned: ExternalPreviewMessage[] = [];
  for (const m of messages) {
    if (!m) continue;
    if (m.role === 'system') {
      // Still extract metadata like AGENTS.md / shell from legacy cached system blocks
      sanitizeDialogueBlock(m.text ?? '', contextMeta);
      continue;
    }
    if (m.role === 'reasoning') {
      if ((m.text ?? '').trim()) cleaned.push(m);
      continue;
    }
    if (m.role === 'tool') {
      const rawCandidate = m.toolMeta?.outputPreview || m.text || '';
      const delegated = extractCodexDelegation(rawCandidate);
      if (delegated) {
        cleaned.push({
          role: 'user',
          text: delegated.formatted,
          timestamp: m.timestamp,
        });
        continue;
      }
      if (m.toolMeta?.outputPreview) {
        const cleanOut = cleanToolOutputPreview(m.toolMeta.outputPreview);
        cleaned.push({
          ...m,
          toolMeta: {
            ...m.toolMeta,
            outputPreview: cleanOut || m.toolMeta.outputPreview,
          },
        });
      } else {
        cleaned.push(m);
      }
      continue;
    }
    const nextText = sanitizeDialogueBlock(m.text ?? '', contextMeta);
    const hasImages = Array.isArray(m.images) && m.images.length > 0;
    if (!nextText && !hasImages) continue;
    const qReply = m.role === 'user' ? parseCodexQuestionReplyTag(nextText) : null;
    cleaned.push({ ...m, text: qReply ? qReply.formattedText : nextText });
  }
  return { messages: cleaned, contextMeta };
}

function classifyToolCategory(name: string): CanonicalToolEventPayload['category'] {
  const low = name.trim().toLowerCase();
  if (/(bash|shell|command|exec|terminal|powershell|run_command)/.test(low)) return 'command';
  if (/(read|view|cat|list|ls|get_file)/.test(low)) return 'read';
  if (/(write|edit|patch|replace|create|delete|apply_patch)/.test(low)) return 'edit';
  if (/(search|grep|find|glob|web)/.test(low)) return 'search';
  if (low.startsWith('mcp_') || low.includes('mcp')) return 'mcp';
  return 'other';
}

function scanJsStringLiteral(
  src: string,
  quoteIndex: number,
  maxChars = 8000,
): { value: string; endIndex: number } | null {
  const quote = src[quoteIndex];
  if (quote !== '"' && quote !== "'" && quote !== '`') return null;
  let out = '';
  const limit = Math.min(src.length, quoteIndex + 1 + maxChars);
  for (let i = quoteIndex + 1; i < limit; i++) {
    const ch = src[i]!;
    if (ch === '\\' && i + 1 < limit) {
      const next = src[i + 1]!;
      if (next === 'n') out += '\n';
      else if (next === 'r') out += '';
      else if (next === 't') out += '\t';
      else out += next;
      i++;
      continue;
    }
    if (ch === quote) {
      return { value: out, endIndex: i };
    }
    out += ch;
  }
  return null;
}

function extractJsQuotedProp(src: string, keys: string[]): string | undefined {
  if (!src || keys.length === 0) return undefined;
  const keyPattern = keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const re = new RegExp(`(?:^|[{,\\s(])["']?(?:${keyPattern})["']?\\s*:\\s*(['"\`])`, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const quoteIdx = m.index + m[0].length - 1;
    const scanned = scanJsStringLiteral(src, quoteIdx);
    if (scanned && scanned.value.trim()) {
      return scanned.value.trim();
    }
  }
  return undefined;
}

function extractJsStringArrayFirstTwo(src: string, key: string): [string?, string?] {
  if (!src) return [undefined, undefined];
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|[{,\\s(])["']?${escaped}["']?\\s*:\\s*\\[`, 'g');
  const m = re.exec(src);
  if (!m) return [undefined, undefined];
  const found: string[] = [];
  let i = m.index + m[0].length;
  const limit = Math.min(src.length, i + 1000);
  while (i < limit && found.length < 2) {
    const ch = src[i]!;
    if (ch === ']') break;
    if (ch === '"' || ch === "'" || ch === '`') {
      const scanned = scanJsStringLiteral(src, i, 300);
      if (!scanned) break;
      if (scanned.value.trim()) found.push(scanned.value.trim());
      i = scanned.endIndex + 1;
      continue;
    }
    i++;
  }
  return [found[0], found[1]];
}

function collapseSingleLineCommand(cmd: string, maxLen = 140): string {
  const single = cmd.replace(/\r?\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return single.length > maxLen ? `${single.slice(0, maxLen)}…` : single;
}

function stripFileUri(raw: string): string {
  const trimmed = raw.trim();
  if (/^file:\/\/\/[A-Za-z]:/i.test(trimmed)) return trimmed.slice('file:///'.length);
  if (/^file:\/\//i.test(trimmed)) return trimmed.slice('file://'.length);
  return trimmed;
}

function compactPathBasename(rawPath: string): string {
  const norm = stripFileUri(rawPath).replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  return parts[parts.length - 1] || norm;
}

function countDiffTextStats(diffText: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diffText.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }
  return { additions, deletions };
}

function unwrapShellCommand(
  rawCmd: unknown,
  parsedCmd?: unknown,
): { command: string; category: CanonicalToolEventPayload['category']; filePath?: string; query?: string } {
  let command = '';
  let category: CanonicalToolEventPayload['category'] = 'command';
  let filePath: string | undefined;
  let query: string | undefined;

  const inspectParsedList = (entries: unknown[]) => {
    const cmds: string[] = [];
    for (const entry of entries) {
      if (typeof entry === 'string' && entry.trim()) {
        cmds.push(entry.trim());
        continue;
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const o = entry as Record<string, unknown>;
      if (typeof o.cmd === 'string' && o.cmd.trim()) cmds.push(o.cmd.trim());
    }
    if (cmds.length > 0) command = cmds.join(' && ');
    if (entries.length === 1 && entries[0] && typeof entries[0] === 'object' && !Array.isArray(entries[0])) {
      const first = entries[0] as Record<string, unknown>;
      const pt = typeof first.type === 'string' ? first.type.toLowerCase() : '';
      if (pt === 'read' || pt === 'list_files') {
        category = 'read';
        if (typeof first.path === 'string' && first.path.trim()) filePath = stripFileUri(first.path);
      } else if (pt === 'search') {
        category = 'search';
        if (typeof first.query === 'string' && first.query.trim()) query = first.query.trim();
        if (typeof first.path === 'string' && first.path.trim()) filePath = stripFileUri(first.path);
      }
    }
  };

  if (Array.isArray(parsedCmd)) {
    inspectParsedList(parsedCmd);
  } else if (parsedCmd && typeof parsedCmd === 'object') {
    inspectParsedList([parsedCmd]);
  } else if (typeof parsedCmd === 'string' && parsedCmd.trim()) {
    command = parsedCmd.trim();
  }

  if (!command) {
    if (Array.isArray(rawCmd)) {
      const parts = rawCmd.map((x) => String(x ?? '')).filter((s) => s.length > 0);
      if (parts.length >= 3) {
        const bin = parts[0]!.toLowerCase();
        const isShell = /(?:^|[/\\])(?:sh|bash|zsh|fish|pwsh|powershell|cmd)(?:\.exe)?$/.test(bin);
        if (isShell) {
          for (let i = 1; i < parts.length - 1; i++) {
            const flag = parts[i]!.toLowerCase();
            if (flag === '-c' || flag === '-lc' || flag === '-ic' || flag === '-command' || flag === '/c' || flag === '/k') {
              command = parts.slice(i + 1).join(' ').trim();
              break;
            }
          }
        }
      }
      if (!command) command = parts.join(' ').trim();
    } else if (typeof rawCmd === 'string') {
      command = rawCmd.trim();
    }
  }

  return { command, category, filePath, query };
}

function extractRunningSummaryLabels(
  obj: Record<string, unknown>,
  rawArgs?: string,
): { activeLabel: string; completedLabel: string } | null {
  if (Array.isArray(obj.labels)) {
    const labels = obj.labels
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((s) => s.trim());
    if (labels.length > 0) {
      return { activeLabel: labels[0]!, completedLabel: labels[1] || labels[0]! };
    }
  }
  for (const key of ['summary', 'text', 'label'] as const) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) {
      const clean = v.trim();
      return { activeLabel: clean, completedLabel: clean };
    }
  }
  if (typeof rawArgs === 'string' && rawArgs.includes('update_running_summary')) {
    const idx = rawArgs.indexOf('update_running_summary');
    const slice = rawArgs.slice(idx, idx + 600);
    const [first, second] = extractJsStringArrayFirstTwo(slice, 'labels');
    if (first) {
      return { activeLabel: first, completedLabel: second || first };
    }
    const single = extractJsQuotedProp(slice, ['summary', 'text', 'label']);
    if (single) {
      return { activeLabel: single, completedLabel: single };
    }
  }
  return null;
}

function pickShortReadableTarget(obj: Record<string, unknown>): string | undefined {
  for (const key of ['target', 'agent', 'agent_name', 'task_name', 'title', 'name']) {
    const v = obj[key];
    if (typeof v === 'string' && v.trim()) {
      const cleaned = v.trim().replace(/^\/root\//, '');
      if (cleaned.length > 0 && cleaned.length <= 60 && !/^[0-9a-f-]{24,}$/i.test(cleaned)) {
        return cleaned;
      }
    }
  }
  return undefined;
}

function unwrapJsonEncodedArgs(obj: Record<string, unknown>): Record<string, unknown> {
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === 'string') {
      const trimmed = v.trim();
      const looksJsonString =
        (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
        (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
        (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
        trimmed === 'true' ||
        trimmed === 'false' ||
        /^-?\d+(?:\.\d+)?$/.test(trimmed);
      if (looksJsonString) {
        try {
          const parsed = JSON.parse(trimmed);
          out[k] = parsed;
          changed = true;
          continue;
        } catch {
          // keep original string
        }
      }
    }
    out[k] = v;
  }
  return changed ? out : obj;
}

function parseAntigravityStepsToTodos(raw: unknown): CanonicalToolEventPayload['todos'] | undefined {
  let arr: unknown = raw;
  if (typeof arr === 'string' && arr.trim().startsWith('[')) {
    try {
      arr = JSON.parse(arr.trim());
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(arr)) return undefined;
  const out: NonNullable<CanonicalToolEventPayload['todos']> = [];
  for (const item of arr) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const o = item as Record<string, unknown>;
    const content = String(o.title ?? o.content ?? o.step ?? o.text ?? '').trim();
    if (!content) continue;
    const rawStatus = String(o.status ?? 'pending').trim().toLowerCase();
    const status =
      rawStatus === 'done' || rawStatus === 'completed' || rawStatus === 'finished'
        ? 'completed'
        : rawStatus === 'in_progress' || rawStatus === 'in-progress' || rawStatus === 'running'
          ? 'in_progress'
          : 'pending';
    out.push({ content: redactSecrets(content), status });
  }
  return out.length > 0 ? out : undefined;
}

function countLinesForDiff(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n/g, '\n').split('\n').length;
}

function computeToolEditLineStats(
  shortName: string,
  obj: Record<string, unknown>,
  rawArgs?: string,
): { additions?: number; deletions?: number } {
  if (shortName === 'edit_file' || shortName === 'replace_file_content' || shortName === 'multi_replace_file_content') {
    const edits = obj.Edits ?? obj.edits ?? obj.ReplacementChunks;
    if (Array.isArray(edits) && edits.length > 0) {
      let add = 0;
      let del = 0;
      for (const ed of edits) {
        if (!ed || typeof ed !== 'object') continue;
        const e = ed as Record<string, unknown>;
        const rep = typeof e.Replacement === 'string' ? e.Replacement : typeof e.ReplacementContent === 'string' ? e.ReplacementContent : typeof e.new_string === 'string' ? e.new_string : '';
        const tgt = typeof e.Target === 'string' ? e.Target : typeof e.TargetContent === 'string' ? e.TargetContent : typeof e.old_string === 'string' ? e.old_string : '';
        if (rep) add += countLinesForDiff(rep);
        if (tgt) del += countLinesForDiff(tgt);
      }
      if (add > 0 || del > 0) return { additions: add, deletions: del };
    }
    const rep =
      typeof obj.Replacement === 'string'
        ? obj.Replacement
        : typeof obj.ReplacementContent === 'string'
          ? obj.ReplacementContent
          : typeof obj.new_string === 'string'
            ? obj.new_string
            : '';
    const tgt =
      typeof obj.Target === 'string'
        ? obj.Target
        : typeof obj.TargetContent === 'string'
          ? obj.TargetContent
          : typeof obj.old_string === 'string'
            ? obj.old_string
            : '';
    if (rep || tgt) {
      return {
        additions: rep ? countLinesForDiff(rep) : 0,
        deletions: tgt ? countLinesForDiff(tgt) : 0,
      };
    }
  }
  if (shortName === 'write_file' || shortName === 'write_to_file' || shortName === 'write') {
    const content =
      typeof obj.Content === 'string'
        ? obj.Content
        : typeof obj.CodeContent === 'string'
          ? obj.CodeContent
          : typeof obj.content === 'string'
            ? obj.content
            : '';
    if (content) return { additions: countLinesForDiff(content), deletions: 0 };
  }
  if ((shortName === 'edit' || shortName === 'str_replace') && (typeof obj.new_string === 'string' || typeof obj.old_string === 'string')) {
    const rep = typeof obj.new_string === 'string' ? obj.new_string : '';
    const tgt = typeof obj.old_string === 'string' ? obj.old_string : '';
    if (rep || tgt) {
      return {
        additions: rep ? countLinesForDiff(rep) : 0,
        deletions: tgt ? countLinesForDiff(tgt) : 0,
      };
    }
  }
  if (typeof rawArgs === 'string' && (rawArgs.includes('*** Update File:') || rawArgs.includes('*** Add File:') || rawArgs.includes('*** Delete File:'))) {
    let add = 0;
    let del = 0;
    for (const line of rawArgs.split(/\r?\n/)) {
      if (line.startsWith('+') && !line.startsWith('+++')) add++;
      else if (line.startsWith('-') && !line.startsWith('---')) del++;
    }
    if (add > 0 || del > 0) return { additions: add, deletions: del };
  }
  return {};
}

function humanizeCodexTool(
  rawName: string,
  obj: Record<string, unknown>,
  rawArgs?: string,
  callId?: string,
): CanonicalToolEventPayload | null {
  const low = rawName.trim().toLowerCase();
  const shortName = low
    .replace(/^mcp__codex_app__/, '')
    .replace(/^codex_app[.:/]/, '')
    .replace(/^default_api:/, '');

  const withCallId = callId ? { callId } : {};

  if (
    shortName === 'request_user_input' ||
    shortName === 'request_user_input_async' ||
    shortName === 'askuserquestion' ||
    shortName === 'ask_user_question' ||
    shortName === 'ask_question' ||
    shortName === 'item/tool/requestuserinput'
  ) {
    const isAsync =
      shortName === 'request_user_input_async' ||
      obj.isBlocking === false ||
      obj.is_blocking === false;
    const questions = parseCodexQuestionItems(obj.questions, isAsync ? callId : undefined);
    const firstQ = questions?.[0];
    const summaryRaw =
      questions && questions.length === 1 && firstQ
        ? stripMarkdownLinksForSummary(firstQ.header || firstQ.question).slice(0, 80)
        : questions && questions.length > 1
          ? `待回答 ${questions.length} 个问题`
          : '交互式提问';
    return {
      toolName: rawName,
      category: 'question',
      summary: redactSecrets(summaryRaw || '交互式提问'),
      ...(questions ? { questions } : {}),
      questionDelivery: isAsync ? 'async' : 'blocking',
      ...withCallId,
    };
  }

  if (shortName === 'update_running_summary') {
    const labels = extractRunningSummaryLabels(obj, rawArgs);
    const active = labels?.activeLabel ? redactSecrets(labels.activeLabel) : '';
    const completed = labels?.completedLabel ? redactSecrets(labels.completedLabel) : '';
    return {
      toolName: 'update_running_summary',
      category: 'phase',
      summary: active,
      ...(completed && completed !== active ? { outputPreview: completed } : {}),
      ...withCallId,
    };
  }

  if (shortName === 'update_focus') {
    const focus = typeof obj.focus === 'string' && obj.focus.trim() ? redactSecrets(obj.focus.trim().slice(0, 120)) : '';
    return {
      toolName: 'update_focus',
      category: 'phase',
      summary: focus,
      ...withCallId,
    };
  }

  if (shortName === 'update_steps' || shortName === 'todowrite' || shortName === 'update_plan') {
    const todos = parseAntigravityStepsToTodos(obj.steps ?? obj.todos ?? obj.plan);
    if (todos && todos.length > 0) {
      const done = todos.filter((t) => t.status === 'completed').length;
      return {
        toolName: rawName,
        category: 'plan',
        summary: `步骤进度 (${done}/${todos.length})`,
        todos,
        ...withCallId,
      };
    }
  }

  if (shortName === 'exit_plan_mode' || shortName === 'exitplanmode') {
    const planMd = typeof obj.plan === 'string' && obj.plan.trim() ? redactSecrets(obj.plan.trim()) : '';
    if (planMd) {
      return {
        toolName: rawName,
        category: 'plan',
        summary: '已提交实施方案',
        planMarkdown: planMd,
        ...withCallId,
      };
    }
  }

  if (shortName === 'schedule') {
    const durSec = typeof obj.DurationSeconds === 'number' && Number.isFinite(obj.DurationSeconds) && obj.DurationSeconds > 0
      ? Math.round(obj.DurationSeconds)
      : null;
    const cronExpr = typeof obj.CronExpression === 'string' && obj.CronExpression.trim() ? obj.CronExpression.trim() : '';
    return {
      toolName: 'schedule',
      category: 'wait',
      summary: durSec ? `已等待定时唤醒 (${durSec}s)` : cronExpr ? `已设置定时任务 (${cronExpr})` : '已设置定时唤醒',
      ...withCallId,
    };
  }

  if (shortName === 'manage_task') {
    const action = typeof obj.Action === 'string' ? obj.Action.trim().toLowerCase() : '';
    if (action === 'status' || action === 'list' || !action) {
      return {
        toolName: 'manage_task',
        category: 'wait',
        summary: action === 'list' ? '已查看后台任务列表' : '已检查后台任务状态',
        ...withCallId,
      };
    }
  }

  if (
    shortName === 'wait_threads' ||
    shortName === 'wait_agent' ||
    (shortName === 'wait' &&
      ('cell_id' in obj ||
        'yield_time_ms' in obj ||
        'session_id' in obj ||
        (typeof rawArgs === 'string' && /["']?(?:cell_id|yield_time_ms|session_id)["']?\s*:/.test(rawArgs))))
  ) {
    return {
      toolName: rawName,
      category: 'wait',
      summary: '已等待聊天',
      ...withCallId,
    };
  }

  if (shortName === 'write_stdin') {
    const chars = obj.chars;
    if (chars === '' || chars === undefined) {
      return {
        toolName: rawName,
        category: 'wait',
        summary: '已等待终端输出',
        ...withCallId,
      };
    }
  }

  if (shortName === 'sleep') {
    return {
      toolName: rawName,
      category: 'wait',
      summary: '已等待',
      ...withCallId,
    };
  }

  if (
    shortName === 'send_message_to_thread' ||
    shortName === 'send_message' ||
    shortName === 'followup_task' ||
    shortName === 'send_input'
  ) {
    const target = pickShortReadableTarget(obj);
    return {
      toolName: rawName,
      category: 'collab',
      summary: target ? `已向子会话发送消息 · ${target}` : '已向子会话发送消息',
      ...withCallId,
    };
  }

  if (shortName === 'spawn_agent' || shortName === 'create_thread') {
    const label = pickShortReadableTarget(obj);
    return {
      toolName: rawName,
      category: 'collab',
      summary: label ? `已创建子会话 · ${label}` : '已创建子会话',
      ...withCallId,
    };
  }

  if (shortName === 'interrupt_agent') {
    const target = pickShortReadableTarget(obj);
    return {
      toolName: rawName,
      category: 'collab',
      summary: target ? `已中断子会话 · ${target}` : '已中断子会话',
      ...withCallId,
    };
  }

  if (shortName === 'close_agent') {
    return { toolName: rawName, category: 'collab', summary: '已关闭子会话', ...withCallId };
  }

  if (shortName === 'read_thread') {
    return { toolName: rawName, category: 'read', summary: '已读取子会话', ...withCallId };
  }

  if (shortName === 'list_threads' || shortName === 'list_archived_threads' || shortName === 'list_agents') {
    return { toolName: rawName, category: 'read', summary: '已查看会话列表', ...withCallId };
  }

  if (shortName === 'handoff_thread' || shortName === 'get_handoff_status') {
    return { toolName: rawName, category: 'collab', summary: '已请求会话交接', ...withCallId };
  }

  if (shortName === 'set_thread_archived') {
    return { toolName: rawName, category: 'other', summary: '已归档会话', ...withCallId };
  }

  if (shortName === 'set_thread_title') {
    const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim().slice(0, 60) : '';
    return {
      toolName: rawName,
      category: 'other',
      summary: title ? `已重命名会话 · ${title}` : '已重命名会话',
      ...withCallId,
    };
  }

  if (shortName === 'list_projects') {
    return { toolName: rawName, category: 'read', summary: '已查看项目列表', ...withCallId };
  }

  if (shortName === 'open_in_codex' || shortName === 'open_page') {
    const targetObj =
      obj.target && typeof obj.target === 'object' && !Array.isArray(obj.target)
        ? (obj.target as Record<string, unknown>)
        : null;
    const rawFp =
      (targetObj && typeof targetObj.path === 'string' && targetObj.path.trim()) ||
      (typeof obj.path === 'string' && obj.path.trim()) ||
      (typeof obj.file_path === 'string' && obj.file_path.trim()) ||
      '';
    const fp = rawFp ? stripFileUri(rawFp) : undefined;
    return {
      toolName: rawName,
      category: 'read',
      summary: fp ? `已打开 · ${compactPathBasename(fp)}` : '已打开文件',
      ...(fp ? { filePath: fp } : {}),
      ...withCallId,
    };
  }

  if (shortName === 'create_worktree') {
    return { toolName: rawName, category: 'other', summary: '已创建工作树', ...withCallId };
  }
  if (shortName === 'get_worktree_creation_status') {
    return { toolName: rawName, category: 'other', summary: '已检查工作树状态', ...withCallId };
  }
  if (shortName === 'archive_worktree') {
    return { toolName: rawName, category: 'other', summary: '已归档工作树', ...withCallId };
  }

  if (shortName === 'js' && typeof obj.title === 'string' && obj.title.trim()) {
    return {
      toolName: rawName,
      category: 'command',
      summary: redactSecrets(obj.title.trim().slice(0, 120)),
      ...withCallId,
    };
  }

  return null;
}

function buildToolMeta(
  toolName: string,
  rawArgs: unknown,
  callId?: string,
): CanonicalToolEventPayload {
  let obj: Record<string, unknown> = {};
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      // e.g. apply_patch or JS exec raw text input
    }
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = unwrapJsonEncodedArgs(rawArgs as Record<string, unknown>);
  }

  const humanized = humanizeCodexTool(
    toolName,
    obj,
    typeof rawArgs === 'string' ? rawArgs : undefined,
    callId,
  );
  if (humanized) return humanized;

  const pickStr = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (Array.isArray(v) && v.length > 0) return v.map(String).join(' ').trim();
    }
    return undefined;
  };

  let command = pickStr('cmd', 'command', 'CommandLine', 'parsedCmd');
  let filePath = pickStr('file_path', 'filePath', 'path', 'Path', 'target_file', 'TargetFile');
  const query = pickStr('query', 'pattern', 'Query', 'q', 'question', 'feature_name');
  let category = command ? 'command' : classifyToolCategory(toolName);

  let summary = toolName;
  if (command) {
    summary = collapseSingleLineCommand(command, 140);
  } else if (filePath) {
    filePath = stripFileUri(filePath);
    summary = `${toolName} · ${filePath.length > 120 ? `${filePath.slice(0, 120)}…` : filePath}`;
  } else if (query) {
    summary = `${toolName} · ${query.length > 120 ? `${query.slice(0, 120)}…` : query}`;
  } else if (typeof rawArgs === 'string' && rawArgs.trim()) {
    const trimmedArgs = rawArgs.trim();
    if (trimmedArgs.includes('*** Update File:') || trimmedArgs.includes('*** Add File:') || trimmedArgs.includes('*** Delete File:')) {
      const m = trimmedArgs.match(/\*\*\* (?:Update|Add|Delete) File:\s*([^\r\n]+)/);
      if (m?.[1]) {
        filePath = m[1].trim();
        category = 'edit';
        summary = `${toolName} · ${filePath}`;
      }
    } else {
      // Codex JS REPL `exec` code-mode quote-aware extraction
      const extractedCmd = extractJsQuotedProp(trimmedArgs, ['cmd', 'command', 'CommandLine']);
      const extractedPath = extractJsQuotedProp(trimmedArgs, ['file_path', 'filePath', 'path', 'target_file']);
      const allMcpMatches = Array.from(trimmedArgs.matchAll(/\b(mcp__[a-zA-Z0-9_]+)\b/g)).map((m) => m[1]!);
      const nonSummaryMcp = allMcpMatches.find((m) => m !== 'mcp__codex_app__update_running_summary');

      if (extractedCmd) {
        command = extractedCmd;
        category = 'command';
        summary = collapseSingleLineCommand(command, 140);
      } else if (nonSummaryMcp) {
        const humMcp = humanizeCodexTool(nonSummaryMcp, obj, trimmedArgs, callId);
        if (humMcp) return humMcp;
        category = 'mcp';
        summary = nonSummaryMcp;
      } else if (/mcp__codex_app__update_running_summary/.test(trimmedArgs)) {
        const humPhase = humanizeCodexTool('mcp__codex_app__update_running_summary', obj, trimmedArgs, callId);
        if (humPhase) return humPhase;
      } else if (/\bwrite_stdin\s*\(/.test(trimmedArgs) && /chars\s*:\s*["']{2}/.test(trimmedArgs)) {
        return {
          toolName,
          category: 'wait',
          summary: '已等待终端输出',
          ...(callId ? { callId } : {}),
        };
      } else if (extractedPath) {
        filePath = stripFileUri(extractedPath);
        summary = `${toolName} · ${filePath.length > 120 ? `${filePath.slice(0, 120)}…` : filePath}`;
      } else {
        const firstLine = trimmedArgs
          .split(/\r?\n/)
          .map((l) => l.trim())
          .find((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('/*'));
        if (firstLine && firstLine !== '{' && firstLine !== '}') {
          const concise = firstLine.length > 110 ? `${firstLine.slice(0, 110)}…` : firstLine;
          summary = `${toolName} · ${concise}`;
        }
      }
    }
  }

  const shortNameForDiff = toolName
    .trim()
    .toLowerCase()
    .replace(/^default_api:/, '');
  const lineStats = computeToolEditLineStats(
    shortNameForDiff,
    obj,
    typeof rawArgs === 'string' ? rawArgs : undefined,
  );

  return {
    toolName,
    category,
    summary: redactSecrets(summary),
    ...(callId ? { callId } : {}),
    ...(command ? { command: redactSecrets(command.slice(0, 600)) } : {}),
    ...(filePath ? { filePath } : {}),
    ...(lineStats.additions !== undefined ? { additions: lineStats.additions } : {}),
    ...(lineStats.deletions !== undefined ? { deletions: lineStats.deletions } : {}),
  };
}

function extractOutputText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((sub) =>
        sub && typeof sub === 'object' && typeof (sub as Record<string, unknown>).text === 'string'
          ? String((sub as Record<string, unknown>).text)
          : '',
      )
      .filter(Boolean)
      .join('\n');
  }
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    if (typeof o.output === 'string') return o.output;
    if (typeof o.stdout === 'string') return o.stdout;
    if (typeof o.text === 'string') return o.text;
  }
  return '';
}

function extractContentParts(
  content: unknown,
  contextMeta: ExternalContextMeta,
  onCwd?: (cwd: string) => void,
): {
  text: string;
  images: ExternalPreviewImage[];
  toolCalls: CanonicalToolEventPayload[];
  toolResults: Array<{ callId?: string; outputPreview: string; isError?: boolean }>;
} {
  if (typeof content === 'string') {
    const clean = sanitizeDialogueBlock(content, contextMeta, onCwd);
    return { text: clean, images: [], toolCalls: [], toolResults: [] };
  }
  if (!Array.isArray(content)) {
    return { text: '', images: [], toolCalls: [], toolResults: [] };
  }

  const textParts: string[] = [];
  const images: ExternalPreviewImage[] = [];
  const toolCalls: CanonicalToolEventPayload[] = [];
  const toolResults: Array<{ callId?: string; outputPreview: string; isError?: boolean }> = [];

  for (const item of content) {
    if (typeof item === 'string') {
      const clean = sanitizeDialogueBlock(item, contextMeta, onCwd);
      if (clean) textParts.push(clean);
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    const type = typeof block.type === 'string' ? block.type : '';
    const typeLow = type.toLowerCase();

    if (typeLow === 'text' || typeLow === 'input_text' || typeLow === 'output_text') {
      const rawText =
        typeof block.text === 'string'
          ? block.text
          : typeof block.content === 'string'
            ? block.content
            : '';
      const clean = sanitizeDialogueBlock(rawText, contextMeta, onCwd);
      if (clean) textParts.push(clean);
    } else if (type === 'image' && block.source && typeof block.source === 'object') {
      const src = block.source as Record<string, unknown>;
      const mediaType = typeof src.media_type === 'string' ? src.media_type : 'image/png';
      const data = typeof src.data === 'string' ? src.data : '';
      if (data && data.length <= 5_500_000) {
        images.push({ mimeType: mediaType, dataUrl: `data:${mediaType};base64,${data}` });
      }
    } else if (type === 'input_image' || type === 'image_url') {
      const rawUrl =
        typeof block.image_url === 'string'
          ? block.image_url
          : block.image_url &&
              typeof block.image_url === 'object' &&
              typeof (block.image_url as Record<string, unknown>).url === 'string'
            ? String((block.image_url as Record<string, unknown>).url)
            : '';
      if (rawUrl && (rawUrl.startsWith('data:image/') || rawUrl.startsWith('https://')) && rawUrl.length <= 5_500_000) {
        const mimeMatch = rawUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);/);
        images.push({ mimeType: mimeMatch?.[1] ?? 'image/png', dataUrl: rawUrl });
      }
    } else if (type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : 'tool';
      const callId = typeof block.id === 'string' ? block.id : undefined;
      toolCalls.push(buildToolMeta(name, block.input, callId));
    } else if (type === 'tool_result') {
      const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : undefined;
      const rawOut = redactSecrets(extractOutputText(block.content).trim());
      const delegated = extractCodexDelegation(rawOut);
      if (delegated) {
        textParts.push(delegated.formatted);
        continue;
      }
      const compact = cleanToolOutputPreview(rawOut);
      if (compact || block.is_error === true) {
        toolResults.push({
          callId,
          outputPreview: compact.length > 600 ? `${compact.slice(0, 600)}…` : compact,
          isError: block.is_error === true,
        });
      }
    }
  }

  return {
    text: textParts.join('\n\n').trim(),
    images,
    toolCalls,
    toolResults,
  };
}

export interface ParseTranscriptOptions {
  /** Optional cap keeping only the newest N parsed messages. Omit or <= 0 to return all messages. */
  maxMessages?: number;
  /** Deterministic prefix for stable per-message IDs (e.g. chunk byte offset). */
  idPrefix?: string;
}

export function parseExternalTranscript(
  harness: string,
  rawText: string,
  opts?: ParseTranscriptOptions,
): ParsedTranscript {
  const messages: ExternalPreviewMessage[] = [];
  const toolIndexByCallId = new Map<string, number>();
  const seenReasoningIds = new Set<string>();
  const contextMeta: ExternalContextMeta = {};
  let inferredTitle: string | undefined;
  let inferredCwd: string | undefined;
  let hasCodexItemCompleted = false;

  const setCwd = (cand: string) => {
    if (!inferredCwd && cand.trim()) inferredCwd = cand.trim();
  };

  const pushDialogue = (
    role: 'user' | 'assistant',
    rawContent: string,
    timestamp?: string,
    images?: ExternalPreviewImage[],
    phase?: string,
  ) => {
    let effectiveContent = rawContent.trim();
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!effectiveContent && !hasImages) return;

    if (role === 'user' && effectiveContent) {
      const qReply = parseCodexQuestionReplyTag(effectiveContent);
      if (qReply) {
        const maskedReplyAnswers: ToolQuestionAnswerItem[] = qReply.answers.map((a) => ({ ...a }));

        const applyAnswersToTarget = (target: ExternalPreviewMessage, subset: ToolQuestionAnswerItem[]) => {
          if (!target.toolMeta || target.toolMeta.category !== 'question') return;
          const qs = target.toolMeta.questions ?? [];
          const normalized = subset.map((ans) => {
            const matchedQ = qs.find(
              (q) =>
                (ans.questionItemId && q.id === ans.questionItemId) ||
                (ans.question && q.question === ans.question),
            );
            if (matchedQ?.isSecret) {
              ans.answer = '••••••';
              ans.isSecret = true;
            }
            return { ...ans };
          });
          const existing = target.toolMeta.questionAnswers ?? [];
          const merged = [...existing];
          for (const item of normalized) {
            const dup = merged.some(
              (m) =>
                (item.questionItemId && m.questionItemId === item.questionItemId) ||
                (item.question && m.question === item.question && m.answer === item.answer),
            );
            if (!dup) merged.push(item);
          }
          target.toolMeta = {
            ...target.toolMeta,
            questionAnswers: merged,
          };
        };

        let matchedAny = false;
        for (const cid of qReply.callIds) {
          const idx = toolIndexByCallId.get(cid);
          if (idx !== undefined && messages[idx]) {
            const subset = maskedReplyAnswers.filter(
              (a) => !a.questionItemId || extractAsyncCallIdFromQuestionItemId(a.questionItemId) === cid,
            );
            applyAnswersToTarget(messages[idx]!, subset.length > 0 ? subset : maskedReplyAnswers);
            matchedAny = true;
          }
        }
        if (!matchedAny) {
          // Fallback: match the latest unanswered question tool call by question text
          for (let i = messages.length - 1; i >= 0; i--) {
            const cand = messages[i];
            if (cand?.role !== 'tool' || cand.toolMeta?.category !== 'question') continue;
            if (cand.toolMeta.questionAnswers && cand.toolMeta.questionAnswers.length > 0) continue;
            const qs = cand.toolMeta.questions ?? [];
            const overlaps = maskedReplyAnswers.some(
              (a) => a.question && qs.some((q) => q.question === a.question),
            );
            if (overlaps) {
              applyAnswersToTarget(cand, maskedReplyAnswers);
              break;
            }
          }
        }

        effectiveContent = formatQuestionReplyText(
          maskedReplyAnswers,
          qReply.prefixText,
          qReply.suffixText,
        );
      }
    }

    const redacted = effectiveContent ? redactSecrets(effectiveContent) : '';
    const bounded = redacted.length > 32_000 ? `${redacted.slice(0, 32_000)}\n…(已截断)` : redacted;
    const normPhase =
      role === 'assistant' && (phase === 'commentary' || phase === 'final_answer')
        ? phase
        : undefined;

    // Deduplicate identical recent turn emitted by both response_item and event_msg
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 6); i--) {
      const prev = messages[i];
      if (prev.role === role && prev.text === bounded) {
        if (hasImages && (!prev.images || prev.images.length === 0)) {
          prev.images = images;
        }
        if (normPhase && !prev.phase) {
          prev.phase = normPhase;
        }
        return;
      }
    }

    messages.push({
      role,
      text: bounded,
      ...(normPhase ? { phase: normPhase } : {}),
      timestamp,
      ...(hasImages ? { images } : {}),
    });
    if (role === 'user' && !inferredTitle && effectiveContent) {
      const cand = cleanTitleCandidate(effectiveContent);
      if (cand) inferredTitle = cand;
    }
  };

  const pushToolCall = (meta: CanonicalToolEventPayload, timestamp?: string) => {
    // Drop empty phase markers (e.g. update_running_summary with no extractable label)
    if ((meta.category === 'phase' || meta.category === 'phase_fallback') && !meta.summary.trim()) {
      return;
    }
    if (meta.callId && toolIndexByCallId.has(meta.callId)) {
      const idx = toolIndexByCallId.get(meta.callId)!;
      const target = messages[idx];
      if (target?.toolMeta) {
        const prevMeta = target.toolMeta;
        const nextSummary =
          meta.summary && meta.summary !== meta.toolName
            ? meta.summary
            : prevMeta.summary || meta.summary;
        const merged: CanonicalToolEventPayload = {
          ...prevMeta,
          ...meta,
          toolName:
            prevMeta.toolName && prevMeta.toolName !== 'tool_result'
              ? prevMeta.toolName
              : meta.toolName,
          category:
            meta.category && meta.category !== 'other'
              ? meta.category
              : prevMeta.category,
          summary: nextSummary,
          command: meta.command || prevMeta.command,
          filePath: meta.filePath || prevMeta.filePath,
          outputPreview:
            meta.category === 'wait' && !meta.isError
              ? undefined
              : meta.outputPreview || prevMeta.outputPreview,
          isError: Boolean(meta.isError || prevMeta.isError),
          additions: meta.additions ?? prevMeta.additions,
          deletions: meta.deletions ?? prevMeta.deletions,
          questions: meta.questions && meta.questions.length > 0 ? meta.questions : prevMeta.questions,
          questionDelivery: meta.questionDelivery || prevMeta.questionDelivery,
          questionAnswers:
            meta.questionAnswers && meta.questionAnswers.length > 0
              ? meta.questionAnswers
              : prevMeta.questionAnswers,
        };
        target.toolMeta = merged;
        target.text = merged.summary;
        if (timestamp && !target.timestamp) target.timestamp = timestamp;
      }
      return;
    }
    const idx = messages.length;
    messages.push({
      role: 'tool',
      text: meta.summary,
      timestamp,
      toolMeta: meta,
    });
    if (meta.callId) {
      toolIndexByCallId.set(meta.callId, idx);
    }
  };

  const attachToolResult = (
    callId: string | undefined,
    outputPreview: string,
    isError?: boolean,
    rawOutput?: string,
    resultTs?: string,
  ) => {
    if (callId && toolIndexByCallId.has(callId)) {
      const idx = toolIndexByCallId.get(callId)!;
      const target = messages[idx];
      if (target?.toolMeta) {
        if (resultTs) {
          target.endTimestamp = resultTs;
        }
        // Parse exact edit_file summary delta like `(+54/-19 lines)` when reported by Antigravity
        const diffDeltaMatch = (rawOutput ?? outputPreview).match(/\(\+(\d+)\/-(\d+)\s+lines?\)/i);
        const parsedAdd = diffDeltaMatch ? Number(diffDeltaMatch[1]) : undefined;
        const parsedDel = diffDeltaMatch ? Number(diffDeltaMatch[2]) : undefined;
        if (target.toolMeta.category === 'question') {
          const parsedRes = extractQuestionAnswersFromToolOutput(
            rawOutput ?? outputPreview,
            target.toolMeta.questions,
          );
          if (parsedRes.isAcceptedAck) {
            return;
          }
          if (parsedRes.answers && parsedRes.answers.length > 0) {
            target.toolMeta = {
              ...target.toolMeta,
              questionAnswers: parsedRes.answers,
              ...(isError ? { isError: true } : {}),
            };
            return;
          }
        }
        const isQuietWait = target.toolMeta.category === 'wait' && !isError;
        target.toolMeta = {
          ...target.toolMeta,
          outputPreview: isQuietWait ? undefined : outputPreview || target.toolMeta.outputPreview,
          ...(parsedAdd !== undefined && Number.isFinite(parsedAdd) ? { additions: parsedAdd } : {}),
          ...(parsedDel !== undefined && Number.isFinite(parsedDel) ? { deletions: parsedDel } : {}),
          ...(isError ? { isError: true } : {}),
        };
      }
      return;
    }
    // When item_completed is present, unmatched response_item outputs belong to skipped exec/wait V8 carriers
    if (hasCodexItemCompleted) {
      return;
    }
    // Only emit standalone tool result if it has no matching call and carries concise non-empty info
    if (outputPreview) {
      messages.push({
        role: 'tool',
        text: outputPreview.split('\n')[0]?.slice(0, 140) || '工具输出',
        toolMeta: {
          toolName: 'tool_result',
          category: 'other',
          summary: outputPreview.split('\n')[0]?.slice(0, 140) || '工具输出',
          outputPreview,
          ...(callId ? { callId } : {}),
          ...(isError ? { isError: true } : {}),
        },
      });
    }
  };

  const handleCodexReasoningSummary = (rawTexts: string[], id?: string, timestamp?: string) => {
    if (id) {
      if (seenReasoningIds.has(id)) return;
      seenReasoningIds.add(id);
    }
    const joined = rawTexts
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    if (!joined) return;
    const redacted = redactSecrets(joined);
    const lines = redacted
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const firstLine = lines[0] ?? '';
    const boldMatch = redacted.match(/^\*\*([^*\n]{2,100})\*\*$/);
    const isHeadlineOnly = Boolean(boldMatch) || (lines.length === 1 && firstLine.length <= 100);

    if (isHeadlineOnly) {
      const headline = (boldMatch?.[1] ?? firstLine.replace(/^\*\*|\*\*$/g, '').replace(/^[#>*\-\s]+/, '')).trim();
      if (!headline) return;
      // Ignore generic placeholder reasoning summaries
      if (/^(?:waiting for response body|thinking\.{0,3}|思考中\.{0,3})$/i.test(headline)) return;
      // Avoid repeating identical adjacent phase_fallback
      const prev = messages[messages.length - 1];
      if (prev?.role === 'tool' && prev.toolMeta?.category === 'phase_fallback' && prev.toolMeta.summary === headline) {
        return;
      }
      pushToolCall(
        {
          toolName: 'reasoning_summary',
          category: 'phase_fallback',
          summary: headline,
        },
        timestamp,
      );
      return;
    }

    // Deduplicate identical recent multi-paragraph reasoning
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 3); i--) {
      const prev = messages[i];
      if (prev.role === 'reasoning' && prev.text === redacted) return;
    }
    messages.push({
      role: 'reasoning',
      text: redacted.length > 16_000 ? `${redacted.slice(0, 16_000)}\n…(已截断)` : redacted,
      timestamp,
    });
  };

  const processCodexCompletedItem = (item: Record<string, unknown>, timestamp?: string) => {
    const itemType = typeof item.type === 'string' ? item.type : '';
    const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined;

    if (itemType === 'UserMessage') {
      const { text, images } = extractContentParts(item.content, contextMeta, setCwd);
      if (text || images.length > 0) pushDialogue('user', text, timestamp, images);
      return;
    }

    if (itemType === 'AgentMessage') {
      // Async question delivery mirrors request_user_input_async function_call
      if (item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length > 0) {
        if (!itemId || !toolIndexByCallId.has(itemId)) {
          const questions = parseCodexQuestionItems(item.questions, itemId);
          if (questions && questions.length > 0) {
            const firstQ = questions[0]!;
            const summaryRaw =
              questions.length === 1
                ? stripMarkdownLinksForSummary(firstQ.header || firstQ.question).slice(0, 80)
                : `待回答 ${questions.length} 个问题`;
            pushToolCall(
              {
                toolName: 'request_user_input_async',
                category: 'question',
                summary: redactSecrets(summaryRaw || '交互式提问'),
                questions,
                questionDelivery: 'async',
                ...(itemId ? { callId: itemId } : {}),
              },
              timestamp,
            );
          }
        }
        return;
      }
      const { text, images } = extractContentParts(item.content, contextMeta, setCwd);
      const itemPhase = typeof item.phase === 'string' ? item.phase.trim().toLowerCase() : undefined;
      if (text || images.length > 0) pushDialogue('assistant', text, timestamp, images, itemPhase);
      return;
    }

    if (itemType === 'Reasoning') {
      const texts: string[] = [];
      if (Array.isArray(item.summary_text)) {
        for (const s of item.summary_text) {
          if (typeof s === 'string' && s.trim()) texts.push(s.trim());
        }
      }
      if (texts.length === 0 && typeof item.text === 'string' && item.text.trim()) {
        texts.push(item.text.trim());
      }
      handleCodexReasoningSummary(texts, itemId, timestamp);
      return;
    }

    if (itemType === 'CommandExecution') {
      const unwrapped = unwrapShellCommand(item.command, item.parsed_cmd ?? item.parsedCmd);
      const rawOut = redactSecrets(
        extractOutputText(item.aggregated_output ?? item.aggregatedOutput ?? item.output ?? '').trim(),
      );
      const cleanedOut = cleanToolOutputPreview(rawOut);
      const exitCode =
        typeof item.exit_code === 'number'
          ? item.exit_code
          : typeof item.exitCode === 'number'
            ? item.exitCode
            : undefined;
      const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
      const isErr = status === 'failed' || status === 'error' || status === 'declined' || (exitCode !== undefined && exitCode !== 0);

      let summary = unwrapped.command ? collapseSingleLineCommand(unwrapped.command, 140) : '执行命令';
      if (unwrapped.category === 'read' && unwrapped.filePath && !unwrapped.command) {
        summary = `读取 · ${unwrapped.filePath}`;
      } else if (unwrapped.category === 'search' && unwrapped.query && !unwrapped.command) {
        summary = `搜索 · ${unwrapped.query}`;
      }

      pushToolCall(
        {
          toolName: 'exec_command',
          category: unwrapped.category,
          summary: redactSecrets(summary),
          ...(itemId ? { callId: itemId } : {}),
          ...(unwrapped.command ? { command: redactSecrets(unwrapped.command.slice(0, 600)) } : {}),
          ...(unwrapped.filePath ? { filePath: unwrapped.filePath } : {}),
          ...(cleanedOut ? { outputPreview: cleanedOut.length > 600 ? `${cleanedOut.slice(0, 600)}…` : cleanedOut } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(isErr ? { isError: true } : {}),
        },
        timestamp,
      );
      return;
    }

    if (itemType === 'FileChange') {
      const rawChanges = item.changes;
      let additions = 0;
      let deletions = 0;
      const paths: string[] = [];
      const diffParts: string[] = [];

      if (rawChanges && typeof rawChanges === 'object' && !Array.isArray(rawChanges)) {
        for (const [rawPath, rawEntry] of Object.entries(rawChanges as Record<string, unknown>)) {
          const fp = stripFileUri(rawPath);
          if (fp) paths.push(fp);
          if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
            const entry = rawEntry as Record<string, unknown>;
            const diffStr =
              typeof entry.unified_diff === 'string'
                ? entry.unified_diff
                : typeof entry.diff === 'string'
                  ? entry.diff
                  : typeof entry.patch === 'string'
                    ? entry.patch
                    : '';
            if (diffStr) {
              const st = countDiffTextStats(diffStr);
              additions += st.additions;
              deletions += st.deletions;
              if (diffParts.length < 2) diffParts.push(diffStr);
            } else if (entry.type === 'add' && typeof entry.content === 'string') {
              const lineCount = entry.content.split(/\r?\n/).length;
              additions += lineCount;
            }
          }
        }
      } else if (Array.isArray(rawChanges)) {
        for (const rawEntry of rawChanges) {
          if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
          const entry = rawEntry as Record<string, unknown>;
          const rawPath =
            typeof entry.path === 'string'
              ? entry.path
              : typeof entry.filePath === 'string'
                ? entry.filePath
                : typeof entry.file_path === 'string'
                  ? entry.file_path
                  : '';
          if (rawPath) paths.push(stripFileUri(rawPath));
          const diffStr =
            typeof entry.unified_diff === 'string'
              ? entry.unified_diff
              : typeof entry.diff === 'string'
                ? entry.diff
                : typeof entry.patch === 'string'
                  ? entry.patch
                  : '';
          if (diffStr) {
            const st = countDiffTextStats(diffStr);
            additions += st.additions;
            deletions += st.deletions;
            if (diffParts.length < 2) diffParts.push(diffStr);
          }
        }
      }

      const primaryPath = paths[0];
      const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
      const isErr = status === 'failed' || status === 'error' || status === 'declined';
      const summary =
        paths.length > 1
          ? `修改 ${paths.length} 个文件 · ${compactPathBasename(primaryPath!)}`
          : primaryPath
            ? compactPathBasename(primaryPath)
            : '修改文件';
      const diffPreview = diffParts.join('\n').trim();
      pushToolCall(
        {
          toolName: 'apply_patch',
          category: 'edit',
          summary: redactSecrets(summary),
          ...(itemId ? { callId: itemId } : {}),
          ...(primaryPath ? { filePath: primaryPath } : {}),
          ...(diffPreview ? { outputPreview: redactSecrets(diffPreview.slice(0, 800)) } : {}),
          ...(additions > 0 ? { additions } : {}),
          ...(deletions > 0 ? { deletions } : {}),
          ...(isErr ? { isError: true } : {}),
        },
        timestamp,
      );
      return;
    }

    if (itemType === 'McpToolCall') {
      const server = typeof item.server === 'string' ? item.server.trim() : '';
      const tool = typeof item.tool === 'string' ? item.tool.trim() : '';
      const fullName = server === 'codex_app' && tool ? `mcp__codex_app__${tool}` : tool || server || 'mcp_tool';
      const argsObj =
        item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
          ? (item.arguments as Record<string, unknown>)
          : {};
      const meta = buildToolMeta(fullName, argsObj, itemId);
      const status = typeof item.status === 'string' ? item.status.toLowerCase() : '';
      const resObj =
        item.result && typeof item.result === 'object' && !Array.isArray(item.result)
          ? (item.result as Record<string, unknown>)
          : null;
      const isErr = status === 'failed' || status === 'error' || resObj?.isError === true;

      if (meta.category === 'phase') {
        pushToolCall(meta, timestamp);
        return;
      }

      if (meta.category === 'wait' && !isErr) {
        pushToolCall(meta, timestamp);
        return;
      }

      const rawOut = resObj ? redactSecrets(extractOutputText(resObj.content ?? resObj).trim()) : '';
      const cleanedOut = cleanToolOutputPreview(rawOut);
      pushToolCall(
        {
          ...meta,
          ...(cleanedOut ? { outputPreview: cleanedOut.length > 600 ? `${cleanedOut.slice(0, 600)}…` : cleanedOut } : {}),
          ...(isErr ? { isError: true } : {}),
        },
        timestamp,
      );
      return;
    }

    if (itemType === 'SubAgentActivity') {
      const rawAgentPath = typeof item.agent_path === 'string' ? item.agent_path.trim() : '';
      const agentName = rawAgentPath ? compactPathBasename(rawAgentPath) : '';
      const kind = typeof item.kind === 'string' ? item.kind.toLowerCase() : '';
      let summary = '子会话协同';
      if (kind === 'started' || kind === 'spawned') {
        summary = agentName ? `已创建子会话 · ${agentName}` : '已创建子会话';
      } else if (kind === 'completed' || kind === 'finished') {
        summary = agentName ? `子会话已完成 · ${agentName}` : '子会话已完成';
      } else if (agentName) {
        summary = `子会话协同 · ${agentName}`;
      }
      pushToolCall(
        {
          toolName: 'subagent_activity',
          category: 'collab',
          summary,
          ...(itemId ? { callId: itemId } : {}),
        },
        timestamp,
      );
      return;
    }

    if (itemType === 'ImageView') {
      const rawPath = typeof item.path === 'string' ? item.path.trim() : '';
      const fp = rawPath ? stripFileUri(rawPath) : undefined;
      pushToolCall(
        {
          toolName: 'view_image',
          category: 'read',
          summary: fp ? `查看图片 · ${compactPathBasename(fp)}` : '查看图片',
          ...(itemId ? { callId: itemId } : {}),
          ...(fp ? { filePath: fp } : {}),
        },
        timestamp,
      );
      return;
    }

    if (itemType === 'Extension') {
      const kind = typeof item.kind === 'string' ? item.kind.toLowerCase() : '';
      if (kind === 'web.search' || kind.includes('search')) {
        const actionObj =
          item.action && typeof item.action === 'object' && !Array.isArray(item.action)
            ? (item.action as Record<string, unknown>)
            : null;
        const queryStr =
          (typeof item.query === 'string' && item.query.trim()) ||
          (actionObj && typeof actionObj.url === 'string' && actionObj.url.trim()) ||
          '网页搜索';
        pushToolCall(
          {
            toolName: 'web_search',
            category: 'web',
            summary: redactSecrets(queryStr.slice(0, 140)),
            ...(itemId ? { callId: itemId } : {}),
          },
          timestamp,
        );
      }
      return;
    }

    if (itemType === 'ContextCompaction') {
      pushToolCall(
        {
          toolName: 'context_compaction',
          category: 'other',
          summary: '已压缩上下文',
          ...(itemId ? { callId: itemId } : {}),
        },
        timestamp,
      );
      return;
    }

    if (itemType === 'FunctionCallOutput') {
      const rawOut = redactSecrets(extractOutputText(item.output).trim());
      const delegated = extractCodexDelegation(rawOut);
      if (delegated) {
        pushDialogue('user', delegated.formatted, timestamp);
      }
    }
  };

  const pendingAgyToolCallIds: string[] = [];

  const extractAntigravityModelAndEffort = (rawModel: string) => {
    const trimmed = rawModel.trim();
    if (!trimmed) return;
    const effortMatch = trimmed.match(/^(.*?)-(off|none|minimal|low|medium|high|xhigh|max)$/i);
    if (effortMatch && effortMatch[1]) {
      contextMeta.detectedModel = effortMatch[1].trim();
      contextMeta.detectedEffort = effortMatch[2]!.toLowerCase();
    } else {
      contextMeta.detectedModel = trimmed;
    }
  };

  const extractAntigravityUserPrompt = (rawContent: string): string => {
    const wsMatch = rawContent.match(/Active Workspaces:\s*\r?\n-\s+([^\r\n]+)/);
    if (wsMatch?.[1]?.trim()) {
      setCwd(wsMatch[1].trim());
    }
    const settingsMatch = rawContent.match(
      /<USER_SETTINGS_CHANGE>[\s\S]*?Model Selection`?\s+from\s+[^\n]+?\s+to\s+([^\n.(]+?)(?:\s*\((Low|Medium|High|XHigh|Max)\))?(?:\.|\r?\n|<)/i,
    );
    if (settingsMatch?.[1]?.trim() && !contextMeta.detectedModel) {
      contextMeta.detectedModel = settingsMatch[1].trim();
      if (settingsMatch[2]?.trim() && !contextMeta.detectedEffort) {
        contextMeta.detectedEffort = settingsMatch[2].trim().toLowerCase();
      }
    }
    const reqMatch = rawContent.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
    if (reqMatch && reqMatch[1]) {
      return redactSecrets(reqMatch[1].trim());
    }
    const stripped = rawContent
      .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
      .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
      .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '')
      .replace(/<identity>[\s\S]*?<\/user_information>/g, '')
      .trim();
    return redactSecrets(stripped);
  };

  const processRecord = (obj: Record<string, unknown>) => {
    if (typeof obj.cwd === 'string') setCwd(obj.cwd);
    const ts =
      typeof obj.timestamp === 'string'
        ? obj.timestamp
        : typeof obj.createdAt === 'string'
          ? obj.createdAt
          : typeof obj.created_at === 'string'
            ? obj.created_at
            : typeof obj.time === 'number' && Number.isFinite(obj.time) && obj.time > 0
              ? new Date(obj.time > 1e12 ? obj.time : obj.time * 1000).toISOString()
              : typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
                ? new Date(obj.createdAt > 1e12 ? obj.createdAt : obj.createdAt * 1000).toISOString()
                : undefined;
    const type = typeof obj.type === 'string' ? obj.type : '';

    // Antigravity Desktop / IDE brain transcript.jsonl step format
    if (typeof obj.step_index === 'number' && typeof obj.source === 'string' && type) {
      const src = obj.source;
      if (src === 'SYSTEM') {
        if (typeof obj.content === 'string') {
          const wsMatch = obj.content.match(/Active Workspaces:\s*\r?\n-\s+([^\r\n]+)/);
          if (wsMatch?.[1]?.trim()) setCwd(wsMatch[1].trim());
        }
        return;
      }
      if (src === 'USER_EXPLICIT' && type === 'USER_INPUT') {
        pendingAgyToolCallIds.length = 0;
        const rawContent = typeof obj.content === 'string' ? obj.content : '';
        const cleanUser = extractAntigravityUserPrompt(rawContent);
        if (cleanUser) {
          pushDialogue('user', cleanUser, ts);
          if (!inferredTitle) {
            const cand = cleanTitleCandidate(cleanUser);
            if (cand) inferredTitle = cand;
          }
        }
        return;
      }
      if (
        src === 'MODEL' &&
        (type === 'PLANNER_RESPONSE' || type === 'MODEL_RESPONSE' || type === 'ASSISTANT_RESPONSE')
      ) {
        if (typeof obj.model === 'string' && obj.model.trim()) {
          extractAntigravityModelAndEffort(obj.model);
        }
        if (typeof obj.thinking === 'string' && obj.thinking.trim()) {
          const redactedThinking = redactSecrets(obj.thinking.trim());
          messages.push({
            role: 'reasoning',
            text:
              redactedThinking.length > 16_000
                ? `${redactedThinking.slice(0, 16_000)}\n…(已截断)`
                : redactedThinking,
            timestamp: ts,
          });
        }
        if (Array.isArray(obj.tool_calls)) {
          obj.tool_calls.forEach((rawTc, idx) => {
            if (!rawTc || typeof rawTc !== 'object' || Array.isArray(rawTc)) return;
            const tc = rawTc as Record<string, unknown>;
            const toolName = typeof tc.name === 'string' && tc.name.trim() ? tc.name.trim() : 'tool';
            const callId = `agy_${obj.step_index}_${idx}`;
            pushToolCall(buildToolMeta(toolName, tc.args ?? tc.arguments, callId), ts);
            pendingAgyToolCallIds.push(callId);
          });
        }
        if (typeof obj.content === 'string' && obj.content.trim()) {
          const cleanAssistant = sanitizeDialogueBlock(obj.content, contextMeta, setCwd) || redactSecrets(obj.content.trim());
          if (cleanAssistant) {
            pushDialogue('assistant', cleanAssistant, ts);
          }
        }
        return;
      }
      if (src === 'MODEL' && type === 'GENERIC') {
        const matchedCallId = pendingAgyToolCallIds.shift();
        if (matchedCallId && typeof obj.content === 'string' && obj.content.trim()) {
          const rawOut = redactSecrets(obj.content.trim());
          const cleaned = cleanToolOutputPreview(rawOut);
          const preview = cleaned.length > 600 ? `${cleaned.slice(0, 600)}…` : cleaned;
          const completedAtMatch = rawOut.match(/^Completed At:\s*(\S+)/m);
          const effectiveEndTs = completedAtMatch?.[1] || ts;
          attachToolResult(matchedCallId, preview, false, rawOut, effectiveEndTs);
        }
        return;
      }
      return;
    }

    // DeepSeek Harness (dsh) SessionEvent JSONL format
    if (type === 'session' && typeof obj.version === 'number' && typeof obj.id === 'string') {
      if (typeof obj.cwd === 'string') setCwd(obj.cwd);
      if (typeof obj.origin === 'string' && obj.origin.trim().toLowerCase() === 'subagent') {
        contextMeta.isSubagent = true;
      }
      if (!inferredTitle && typeof obj.title === 'string') {
        const cand = cleanTitleCandidate(obj.title);
        if (cand) inferredTitle = cand;
      }
      return;
    }
    if (type === 'session/title' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const td = obj.data as Record<string, unknown>;
      if (typeof td.title === 'string') {
        const cand = cleanTitleCandidate(td.title);
        if (cand) inferredTitle = cand;
      }
      return;
    }
    if (
      (type === 'working-directory/change' || type === 'workspace-root/change') &&
      obj.data &&
      typeof obj.data === 'object' &&
      !Array.isArray(obj.data)
    ) {
      const wd = obj.data as Record<string, unknown>;
      if (typeof wd.cwd === 'string') setCwd(wd.cwd);
      else if (typeof wd.path === 'string') setCwd(wd.path);
      return;
    }
    if (
      (type === 'model/selection' || type === 'request/context') &&
      obj.data &&
      typeof obj.data === 'object' &&
      !Array.isArray(obj.data)
    ) {
      const md = obj.data as Record<string, unknown>;
      const prov = typeof md.provider === 'string' ? md.provider.trim() : '';
      const mdl = typeof md.model === 'string' ? md.model.trim() : '';
      if (mdl) {
        contextMeta.detectedModel = prov && !mdl.includes('/') ? `${prov}/${mdl}` : mdl;
      }
      return;
    }
    if (type === 'request/header' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const rd = obj.data as Record<string, unknown>;
      const hdr =
        rd.header && typeof rd.header === 'object' && !Array.isArray(rd.header)
          ? (rd.header as Record<string, unknown>)
          : null;
      const cfg =
        hdr?.config && typeof hdr.config === 'object' && !Array.isArray(hdr.config)
          ? (hdr.config as Record<string, unknown>)
          : null;
      if (cfg) {
        const prov = typeof cfg.provider === 'string' ? cfg.provider.trim() : '';
        const mdl = typeof cfg.model === 'string' ? cfg.model.trim() : '';
        if (mdl) {
          contextMeta.detectedModel = prov && !mdl.includes('/') ? `${prov}/${mdl}` : mdl;
        }
        const eff =
          typeof cfg.reasoningEffort === 'string'
            ? cfg.reasoningEffort.trim()
            : typeof cfg.reasoning_effort === 'string'
              ? cfg.reasoning_effort.trim()
              : '';
        if (eff) contextMeta.detectedEffort = eff;
      }
      return;
    }
    if (type === 'user/message' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const rawData = obj.data as Record<string, unknown>;
      const msgObj =
        rawData.message && typeof rawData.message === 'object' && !Array.isArray(rawData.message)
          ? (rawData.message as Record<string, unknown>)
          : rawData;
      const src =
        msgObj.source && typeof msgObj.source === 'object' && !Array.isArray(msgObj.source)
          ? (msgObj.source as Record<string, unknown>)
          : null;
      const srcKind = typeof src?.kind === 'string' ? src.kind.trim().toLowerCase() : '';
      if (srcKind && srcKind !== 'user') {
        extractContentParts(msgObj.content, contextMeta, setCwd);
        return;
      }
      const { text, images } = extractContentParts(msgObj.content, contextMeta, setCwd);
      if (text || images.length > 0) {
        pushDialogue('user', text, ts, images);
      }
      return;
    }
    if (type === 'assistant/message' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const ad = obj.data as Record<string, unknown>;
      const msgObj =
        ad.message && typeof ad.message === 'object' && !Array.isArray(ad.message)
          ? (ad.message as Record<string, unknown>)
          : null;
      if (!msgObj) return;
      const src =
        msgObj.source && typeof msgObj.source === 'object' && !Array.isArray(msgObj.source)
          ? (msgObj.source as Record<string, unknown>)
          : null;
      if (src) {
        const prov = typeof src.provider === 'string' ? src.provider.trim() : '';
        const mdl = typeof src.model === 'string' ? src.model.trim() : '';
        if (mdl) {
          contextMeta.detectedModel = prov && !mdl.includes('/') ? `${prov}/${mdl}` : mdl;
        }
      }
      if (Array.isArray(msgObj.content)) {
        const textBlocks: unknown[] = [];
        const flushText = () => {
          if (textBlocks.length === 0) return;
          const { text, images } = extractContentParts(textBlocks, contextMeta, setCwd);
          textBlocks.length = 0;
          if (text || images.length > 0) {
            pushDialogue('assistant', text, ts, images);
          }
        };
        for (const rawBlock of msgObj.content) {
          if (!rawBlock || typeof rawBlock !== 'object' || Array.isArray(rawBlock)) continue;
          const b = rawBlock as Record<string, unknown>;
          const bt = typeof b.type === 'string' ? b.type : '';
          if (bt === 'reasoning' && typeof b.text === 'string' && b.text.trim()) {
            flushText();
            const redacted = redactSecrets(b.text.trim());
            messages.push({
              role: 'reasoning',
              text: redacted.length > 16_000 ? `${redacted.slice(0, 16_000)}\n…(已截断)` : redacted,
              timestamp: ts,
            });
          } else if (bt === 'tool-call') {
            flushText();
            const callId = typeof b.id === 'string' && b.id.trim() ? b.id.trim() : undefined;
            if (!callId || !toolIndexByCallId.has(callId)) {
              const toolName = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : 'tool';
              pushToolCall(buildToolMeta(toolName, b.arguments, callId), ts);
            }
          } else {
            textBlocks.push(b);
          }
        }
        flushText();
      }
      return;
    }
    if (type === 'tool/call' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const td = obj.data as Record<string, unknown>;
      const callId = typeof td.callId === 'string' && td.callId.trim() ? td.callId.trim() : undefined;
      if (!callId || !toolIndexByCallId.has(callId)) {
        const toolName = typeof td.name === 'string' && td.name.trim() ? td.name.trim() : 'tool';
        pushToolCall(buildToolMeta(toolName, td.arguments, callId), ts);
      }
      return;
    }
    if (type === 'tool/result' && obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)) {
      const td = obj.data as Record<string, unknown>;
      const msgObj =
        td.message && typeof td.message === 'object' && !Array.isArray(td.message)
          ? (td.message as Record<string, unknown>)
          : null;
      if (!msgObj) return;
      const src =
        msgObj.source && typeof msgObj.source === 'object' && !Array.isArray(msgObj.source)
          ? (msgObj.source as Record<string, unknown>)
          : null;
      const callId =
        (typeof msgObj.toolCallId === 'string' && msgObj.toolCallId.trim()) ||
        (typeof src?.callId === 'string' && src.callId.trim()) ||
        undefined;
      const isErr = msgObj.isError === true;
      let rawOut = redactSecrets(extractOutputText(msgObj.content).trim());
      if (!rawOut && td.error && typeof td.error === 'object' && !Array.isArray(td.error)) {
        const errObj = td.error as Record<string, unknown>;
        const reason =
          (typeof errObj.reason === 'string' && errObj.reason.trim()) ||
          (typeof errObj.code === 'string' && errObj.code.trim()) ||
          '';
        if (reason) rawOut = redactSecrets(reason);
      }
      const cleaned = cleanToolOutputPreview(rawOut);
      const preview = cleaned.length > 600 ? `${cleaned.slice(0, 600)}…` : cleaned;
      attachToolResult(callId, preview, isErr, rawOut);
      return;
    }
    if (
      type === 'turn/start' ||
      type === 'turn/end' ||
      type === 'step/start' ||
      type === 'step/end' ||
      type === 'system/message' ||
      type === 'developer/message' ||
      type === 'assistant/attempt' ||
      type === 'session/end-seed' ||
      type === 'session/title-llm-request' ||
      type.startsWith('compaction/') ||
      type.startsWith('approval/') ||
      type.startsWith('hook/') ||
      type.startsWith('llm/') ||
      type.startsWith('plugin:')
    ) {
      return;
    }

    // Noise / internal telemetry frames
    if (
      type === 'file-history-snapshot' ||
      type === 'progress' ||
      type === 'queue-operation' ||
      type === 'world_state' ||
      type === 'token_usage_record' ||
      type === 'compaction_state' ||
      type === 'todo_state' ||
      type === 'session_end'
    ) {
      return;
    }

    // Claude sidechain subagent logs & meta skill dumps -> drop from main dialogue
    if (obj.isMeta === true || obj.isSidechain === true) {
      return;
    }

    // Summary / session_start metadata lines (Claude / Droid)
    if (type === 'summary' && typeof obj.summary === 'string' && !inferredTitle) {
      const cand = cleanTitleCandidate(obj.summary);
      if (cand) inferredTitle = cand;
      return;
    }
    if (type === 'session_start') {
      if (!inferredTitle && typeof obj.title === 'string') {
        const cand = cleanTitleCandidate(obj.title);
        if (cand) inferredTitle = cand;
      }
      const settingsObj =
        obj.settings && typeof obj.settings === 'object'
          ? (obj.settings as Record<string, unknown>)
          : null;
      const droidPerm = inferDroidPermissionLevel(
        obj.autonomyMode ?? obj.autonomyLevel ?? settingsObj?.autonomyMode ?? settingsObj?.autonomyLevel,
        obj.skipPermissionsUnsafe ?? settingsObj?.skipPermissionsUnsafe,
      );
      if (droidPerm) {
        contextMeta.detectedPermissionLevel = droidPerm;
      }
      return;
    }

    const claudePerm = inferClaudePermissionLevel(obj.permissionMode ?? obj.permission_mode);
    if (claudePerm) {
      contextMeta.detectedPermissionLevel = claudePerm;
    }

    // Codex session_meta & turn_context metadata extraction
    if (harness === 'codex' && (type === 'session_meta' || type === 'turn_context')) {
      const provider = codexModelProvider(obj, obj.payload);
      if (type === 'session_meta' || provider !== undefined) {
        contextMeta.modelProvider = provider ?? 'unknown';
      }
    }
    if (type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      if (typeof payload.cwd === 'string') setCwd(payload.cwd);
      if (typeof payload.model === 'string' && payload.model.trim()) {
        contextMeta.detectedModel = payload.model.trim();
      }
      const codexPerm = inferCodexPermissionLevel(payload);
      if (codexPerm) {
        contextMeta.detectedPermissionLevel = codexPerm;
      }
      applyCodexSessionMetaSubagent(payload, contextMeta);
      return;
    }
    if (type === 'turn_context' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      if (typeof payload.cwd === 'string') setCwd(payload.cwd);
      const codexPerm = inferCodexPermissionLevel(payload);
      if (codexPerm) {
        contextMeta.detectedPermissionLevel = codexPerm;
      }
      const collabSettings =
        payload.collaboration_mode &&
        typeof payload.collaboration_mode === 'object' &&
        (payload.collaboration_mode as Record<string, unknown>).settings &&
        typeof (payload.collaboration_mode as Record<string, unknown>).settings === 'object'
          ? ((payload.collaboration_mode as Record<string, unknown>).settings as Record<string, unknown>)
          : null;
      const mdl =
        (typeof payload.model === 'string' && payload.model.trim()) ||
        (typeof collabSettings?.model === 'string' && collabSettings.model.trim()) ||
        '';
      if (mdl) {
        contextMeta.detectedModel = mdl;
      }
      const reasoningObj =
        payload.reasoning && typeof payload.reasoning === 'object'
          ? (payload.reasoning as Record<string, unknown>)
          : null;
      const eff =
        (typeof payload.effort === 'string' && payload.effort.trim()) ||
        (typeof payload.reasoning_effort === 'string' && payload.reasoning_effort.trim()) ||
        (typeof collabSettings?.reasoning_effort === 'string' && collabSettings.reasoning_effort.trim()) ||
        (typeof collabSettings?.effort === 'string' && collabSettings.effort.trim()) ||
        (typeof reasoningObj?.effort === 'string' && reasoningObj.effort.trim()) ||
        '';
      if (eff) contextMeta.detectedEffort = eff;
      return;
    }

    // Codex rollout response_item
    if (type === 'response_item' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'message') {
        const rawRole = typeof payload.role === 'string' ? payload.role : '';
        // Layer 3: developer / system prompt injections are NEVER user-visible chat turns
        if (rawRole === 'developer' || rawRole === 'system') {
          if (Array.isArray(payload.content)) {
            extractContentParts(payload.content, contextMeta, setCwd);
          }
          return;
        }
        if (rawRole === 'user' || rawRole === 'assistant') {
          const { text, images, toolCalls, toolResults } = extractContentParts(
            payload.content,
            contextMeta,
            setCwd,
          );
          const msgPhase =
            rawRole === 'assistant' && typeof payload.phase === 'string'
              ? payload.phase.trim().toLowerCase()
              : undefined;
          if (text || images.length > 0) {
            pushDialogue(rawRole, text, ts, images, msgPhase);
          }
          for (const tc of toolCalls) pushToolCall(tc, ts);
          for (const tr of toolResults) attachToolResult(tr.callId, tr.outputPreview, tr.isError);
        }
      } else if (pType === 'reasoning') {
        const rId = typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : undefined;
        const texts: string[] = [];
        if (Array.isArray(payload.summary)) {
          for (const entry of payload.summary) {
            if (typeof entry === 'string' && entry.trim()) {
              texts.push(entry.trim());
            } else if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).text === 'string') {
              const t = String((entry as Record<string, unknown>).text).trim();
              if (t) texts.push(t);
            }
          }
        }
        if (texts.length === 0 && typeof payload.text === 'string' && payload.text.trim()) {
          texts.push(payload.text.trim());
        }
        handleCodexReasoningSummary(texts, rId, ts);
      } else if (pType === 'function_call' || pType === 'custom_tool_call') {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const lowName = name.trim().toLowerCase();
        // When Codex App emits authoritative item_completed records, skip internal V8 REPL carrier frames
        if (hasCodexItemCompleted && (lowName === 'exec' || lowName === 'wait')) {
          return;
        }
        const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
        const rawArgs = payload.arguments ?? payload.input;
        // Fallback path: if a JS exec script calls update_running_summary AND another tool, emit phase first
        if (
          lowName === 'exec' &&
          typeof rawArgs === 'string' &&
          rawArgs.includes('update_running_summary')
        ) {
          const phaseMeta = humanizeCodexTool('mcp__codex_app__update_running_summary', {}, rawArgs);
          const primaryMeta = buildToolMeta(name, rawArgs, callId);
          if (phaseMeta && phaseMeta.summary && primaryMeta.category !== 'phase') {
            pushToolCall(phaseMeta, ts);
          }
          pushToolCall(primaryMeta, ts);
          return;
        }
        pushToolCall(buildToolMeta(name, rawArgs, callId), ts);
      } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
        const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
        const rawOut = redactSecrets(extractOutputText(payload.output).trim());
        const delegated = extractCodexDelegation(rawOut);
        if (delegated) {
          pushDialogue('user', delegated.formatted, ts);
          return;
        }
        const cleaned = cleanToolOutputPreview(rawOut);
        const preview = cleaned.length > 600 ? `${cleaned.slice(0, 600)}…` : cleaned;
        const isErr = /"exit_code":\s*[1-9]|^Exit code:\s*[1-9]|^Error:/i.test(rawOut);
        attachToolResult(callId, preview, isErr, rawOut);
      }
      return;
    }

    // Codex event_msg (dialogue turns, reasoning, and authoritative item_completed events)
    if (type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'user_message' && typeof payload.message === 'string') {
        const clean = sanitizeDialogueBlock(payload.message, contextMeta, setCwd);
        if (clean) pushDialogue('user', clean, ts);
      } else if (pType === 'agent_message' && typeof payload.message === 'string') {
        const clean = sanitizeDialogueBlock(payload.message, contextMeta, setCwd);
        if (clean) pushDialogue('assistant', clean, ts);
      } else if (pType === 'agent_reasoning') {
        const rText =
          typeof payload.text === 'string'
            ? payload.text
            : typeof payload.message === 'string'
              ? payload.message
              : '';
        if (rText.trim()) handleCodexReasoningSummary([rText], undefined, ts);
      } else if (pType === 'item_completed' && payload.item && typeof payload.item === 'object' && !Array.isArray(payload.item)) {
        processCodexCompletedItem(payload.item as Record<string, unknown>, ts);
      }
      return;
    }

    // Claude Code v2.1+ and Factory Droid JSONL message lines
    if (obj.message && typeof obj.message === 'object') {
      const msg = obj.message as Record<string, unknown>;
      // Droid hidden LLM-only prompt injection (Layer 3)
      if (typeof msg.visibility === 'string' && msg.visibility.toLowerCase() === 'llm_only') {
        extractContentParts(msg.content, contextMeta, setCwd);
        return;
      }
      if (typeof msg.model === 'string' && msg.model.trim() && !contextMeta.detectedModel) {
        contextMeta.detectedModel = msg.model.trim();
      }
      const roleStr =
        typeof msg.role === 'string'
          ? msg.role
          : type === 'user' || type === 'assistant'
            ? type
            : '';
      if (roleStr === 'system' || roleStr === 'developer') {
        extractContentParts(msg.content, contextMeta, setCwd);
        return;
      }
      if (roleStr === 'user' || roleStr === 'assistant') {
        const { text, images, toolCalls, toolResults } = extractContentParts(
          msg.content,
          contextMeta,
          setCwd,
        );
        if (text || images.length > 0) {
          pushDialogue(roleStr, text, ts, images);
        }
        for (const tc of toolCalls) pushToolCall(tc, ts);
        for (const tr of toolResults) attachToolResult(tr.callId, tr.outputPreview, tr.isError);
      }
      return;
    }

    // Generic JSON message fallback
    const roleStr = typeof obj.role === 'string' ? obj.role : type;
    if (roleStr === 'user' || roleStr === 'assistant') {
      const contentSource = obj.content ?? obj.text ?? obj.prompt ?? obj.message;
      const { text, images, toolCalls, toolResults } = extractContentParts(
        contentSource,
        contextMeta,
        setCwd,
      );
      if (text || images.length > 0) {
        pushDialogue(roleStr, text, ts, images);
      }
      for (const tc of toolCalls) pushToolCall(tc, ts);
      for (const tr of toolResults) attachToolResult(tr.callId, tr.outputPreview, tr.isError);
    }
  };

  const trimmedAll = rawText.trim();
  if (!trimmedAll) {
    return { messages: [], contextMeta };
  }

  const idPrefix = opts?.idPrefix?.trim() || 'ext';
  const finalizeMessages = (): ExternalPreviewMessage[] => {
    for (let i = 0; i < messages.length; i++) {
      if (!messages[i].id) {
        messages[i].id = `${idPrefix}:${i}`;
      }
    }
    const maxMessages = opts?.maxMessages;
    if (typeof maxMessages === 'number' && Number.isFinite(maxMessages) && maxMessages > 0) {
      return messages.slice(-Math.floor(maxMessages));
    }
    return messages;
  };

  // Handle single JSON object files (e.g. Droid .json)
  if (trimmedAll.startsWith('{') && trimmedAll.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmedAll) as Record<string, unknown>;
      if (typeof parsed.cwd === 'string') setCwd(parsed.cwd);
      if (typeof parsed.title === 'string' && parsed.title.trim()) {
        const cand = cleanTitleCandidate(parsed.title);
        if (cand) inferredTitle = cand;
      }
      if (Array.isArray(parsed.messages)) {
        for (const item of parsed.messages) {
          if (item && typeof item === 'object') {
            processRecord(item as Record<string, unknown>);
          }
        }
        return {
          messages: finalizeMessages(),
          inferredTitle,
          inferredCwd,
          contextMeta,
        };
      }
    } catch {
      // Fall through to JSONL parsing
    }
  }

  const records: Record<string, unknown>[] = [];
  let sidechainCount = 0;
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>;
        records.push(rec);
        if (rec.isSidechain === true) sidechainCount++;
        if (
          !hasCodexItemCompleted &&
          rec.type === 'event_msg' &&
          rec.payload &&
          typeof rec.payload === 'object' &&
          !Array.isArray(rec.payload) &&
          (rec.payload as Record<string, unknown>).type === 'item_completed'
        ) {
          hasCodexItemCompleted = true;
        }
      }
    } catch {
      // If a huge Codex session_meta line was truncated at headCap on an older host,
      // recover subagent provenance from the opening JSON prefix (where `source` appears first).
      if (/"type"\s*:\s*"session_meta"/.test(trimmed)) {
        if (
          /"source"\s*:\s*(?:"(?:subagent|sub_agent|internal|memory_consolidation|guardian|compact|review)"|\{\s*"(?:subagent|subAgent|sub_agent|internal|thread_spawn|threadSpawn)"\s*:)/i.test(
            trimmed,
          ) ||
          /"(?:parent_thread_id|parentThreadId|agent_nickname|agentNickname|agent_role|agentRole|agent_path|agentPath)"\s*:\s*"[^"]+"/i.test(
            trimmed,
          )
        ) {
          contextMeta.isSubagent = true;
        }
      }
    }
  }

  if (harness === 'claude' && records.length > 0 && sidechainCount === records.length) {
    contextMeta.isSubagent = true;
  }

  for (const rec of records) {
    processRecord(rec);
  }

  return {
    messages: finalizeMessages(),
    inferredTitle,
    inferredCwd,
    contextMeta,
  };
}

/**
 * Extracts session-level metadata (title, cwd, AGENTS.md/CLAUDE.md/shell/model)
 * from a head-only JSONL snippet without polluting the paginated tail message list.
 */
export function extractTranscriptHeadMeta(
  harness: string,
  headRawText: string,
): Pick<ParsedTranscript, 'inferredTitle' | 'inferredCwd' | 'contextMeta'> {
  if (!headRawText.trim()) {
    return { contextMeta: {} };
  }
  const parsed = parseExternalTranscript(harness, headRawText, { idPrefix: 'head' });
  return {
    inferredTitle: parsed.inferredTitle,
    inferredCwd: parsed.inferredCwd,
    contextMeta: parsed.contextMeta,
  };
}

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetAtIso: string | null;
}

export interface CodexCreditsMeta {
  hasCredits: boolean;
  unlimited: boolean;
  balance?: string | null;
}

export interface CodexIndividualLimitMeta {
  limit: string;
  used: string;
  remainingPercent: number;
  resetsAt?: string | null;
}

export interface ExtractedCodexRateLimits {
  modelProvider: 'openai';
  sampledAtMs: number;
  limitId: string | null;
  limitName: string | null;
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  rateLimitReachedType: string | null;
  spendControlReached: boolean | null;
  credits?: CodexCreditsMeta | null;
  individualLimit?: CodexIndividualLimitMeta | null;
}

export interface TranscriptLiveState {
  lastEventAt: Date | null;
  turnInProgress: boolean | null;
  hasDialogueMessages: boolean;
  codexRateLimits?: ExtractedCodexRateLimits | null;
}

const CODEX_ACTIVE_TURN_LIVENESS_MS = 30 * 60 * 1000;
const GENERIC_FALLBACK_ACTIVE_WINDOW_MS = 60 * 1000;
const CLAUDE_DROID_ACTIVE_WINDOW_MS = 75 * 1000;
const CLAUDE_DROID_TOOL_LIVENESS_MS = 10 * 60 * 1000;

const GENERIC_EXTERNAL_TITLE_RE =
  /^(?:(?:Claude|Codex|Droid|DSH)\s+Session\s+[A-Za-z0-9_-]+|Antigravity\s+Conversation\s+[A-Za-z0-9_-]+)$/i;

export function isEmptyDroidProbeSession(
  harness: string,
  title: string | null | undefined,
  messageCount: number,
  activeWriting: boolean,
): boolean {
  if (harness !== 'droid' || activeWriting || messageCount > 0) return false;
  const trimmed = (title ?? '').trim();
  if (!trimmed) return true;
  if (trimmed.toLowerCase() === 'new session') return true;
  return GENERIC_EXTERNAL_TITLE_RE.test(trimmed);
}

const EMPTY_ANTIGRAVITY_SQLITE_PROBE_MAX_BYTES = 440_000;

export function isBinaryNonTextTranscriptPath(filePath: string | null | undefined): boolean {
  if (!filePath || typeof filePath !== 'string') return false;
  const low = filePath.trim().toLowerCase();
  if (!low) return false;
  return (
    low.endsWith('.db') ||
    low.endsWith('.sqlite') ||
    low.endsWith('.sqlite3') ||
    low.endsWith('.pb') ||
    low.endsWith('-wal') ||
    low.endsWith('-shm') ||
    low.endsWith('-journal') ||
    low.endsWith('.wal') ||
    low.endsWith('.shm') ||
    low.endsWith('.journal') ||
    low.endsWith('.bin')
  );
}

export function isEmptyAntigravityProbeSession(
  harness: string,
  title: string | null | undefined,
  cwd: string | null | undefined,
  messageCount: number,
  activeWriting: boolean,
  fileSize?: number | null,
): boolean {
  if (harness !== 'antigravity' || activeWriting || messageCount > 0) return false;
  if (cwd && cwd.trim()) return false;
  if (typeof fileSize !== 'number' || !Number.isFinite(fileSize) || fileSize <= 0) return false;
  if (fileSize > EMPTY_ANTIGRAVITY_SQLITE_PROBE_MAX_BYTES) return false;
  const trimmed = (title ?? '').trim();
  if (!trimmed) return true;
  const low = trimmed.toLowerCase();
  if (low === '(untitled)' || low === 'untitled') return true;
  return GENERIC_EXTERNAL_TITLE_RE.test(trimmed);
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

function parseCodexRateWindow(raw: unknown): CodexRateLimitWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawUsed =
    typeof obj.used_percent === 'number'
      ? obj.used_percent
      : typeof obj.usedPercent === 'number'
        ? obj.usedPercent
        : null;
  if (rawUsed === null || !Number.isFinite(rawUsed)) return null;

  const rawMins =
    typeof obj.window_minutes === 'number'
      ? obj.window_minutes
      : typeof obj.windowDurationMins === 'number'
        ? obj.windowDurationMins
        : null;
  const windowDurationMins =
    rawMins !== null && Number.isFinite(rawMins) && rawMins > 0 ? Math.round(rawMins) : null;

  const resetMs = parseTimestampMs(obj.resets_at ?? obj.resetsAt);
  const resetAtIso = resetMs > 0 ? new Date(resetMs).toISOString() : null;

  return {
    usedPercent: Math.min(100, Math.max(0, Math.round(rawUsed * 10) / 10)),
    windowDurationMins,
    resetAtIso,
  };
}

// Only structured provider fields are evidence. A model name, a plan, and
// provider strings quoted in conversation text cannot identify a subscription.
function codexModelProvider(...records: unknown[]): string | undefined {
  let provider: string | undefined;
  for (const record of records) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) continue;
    const obj = record as Record<string, unknown>;
    for (const candidate of [obj, obj.meta]) {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
      const fields = candidate as Record<string, unknown>;
      for (const key of ['model_provider', 'modelProvider', 'model_provider_id', 'modelProviderId']) {
        if (!(key in fields)) continue;
        const value = fields[key];
        const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
        if (!normalized || (provider && provider !== normalized)) return 'unknown';
        provider = normalized;
      }
    }
  }
  return provider;
}

function extractCodexRateLimitsFromPayload(
  event: Record<string, unknown>,
  sampledAtMs: number,
  provider: string | undefined,
): ExtractedCodexRateLimits | null {
  const payload = event.payload as Record<string, unknown>;
  const infoObj =
    payload.info && typeof payload.info === 'object' && !Array.isArray(payload.info)
      ? (payload.info as Record<string, unknown>)
      : null;
  const rlRaw =
    payload.rate_limits ??
    payload.rateLimits ??
    infoObj?.rate_limits ??
    infoObj?.rateLimits;
  if (!rlRaw || typeof rlRaw !== 'object' || Array.isArray(rlRaw)) return null;
  const rl = rlRaw as Record<string, unknown>;
  const eventProvider = codexModelProvider(event, payload, infoObj, rl);
  if ((eventProvider ?? provider) !== 'openai') return null;

  const primary = parseCodexRateWindow(rl.primary);
  const secondary = parseCodexRateWindow(rl.secondary);
  if (!primary && !secondary) return null;

  const pickStr = (a: unknown, b: unknown): string | null => {
    if (typeof a === 'string' && a.trim()) return a.trim();
    if (typeof b === 'string' && b.trim()) return b.trim();
    return null;
  };

  const spendRaw = rl.spend_control_reached ?? rl.spendControlReached;
  const spendControlReached = typeof spendRaw === 'boolean' ? spendRaw : null;

  let credits: CodexCreditsMeta | null = null;
  if (rl.credits && typeof rl.credits === 'object' && !Array.isArray(rl.credits)) {
    const c = rl.credits as Record<string, unknown>;
    const hasCredits = Boolean(c.has_credits ?? c.hasCredits);
    const unlimited = Boolean(c.unlimited);
    const balance =
      typeof c.balance === 'string' && c.balance.trim()
        ? c.balance.trim()
        : typeof c.balance === 'number' && Number.isFinite(c.balance)
          ? String(c.balance)
          : null;
    credits = { hasCredits, unlimited, ...(balance !== null ? { balance } : {}) };
  }

  let individualLimit: CodexIndividualLimitMeta | null = null;
  const rawIndiv = rl.individual_limit ?? rl.individualLimit;
  if (rawIndiv && typeof rawIndiv === 'object' && !Array.isArray(rawIndiv)) {
    const il = rawIndiv as Record<string, unknown>;
    const limit = typeof il.limit === 'string' ? il.limit.trim() : '';
    const used = typeof il.used === 'string' ? il.used.trim() : '';
    const remPct =
      typeof il.remaining_percent === 'number'
        ? il.remaining_percent
        : typeof il.remainingPercent === 'number'
          ? il.remainingPercent
          : 0;
    const resetMs = parseTimestampMs(il.resets_at ?? il.resetsAt);
    if (limit || used) {
      individualLimit = {
        limit,
        used,
        remainingPercent: Number.isFinite(remPct) ? remPct : 0,
        ...(resetMs > 0 ? { resetsAt: new Date(resetMs).toISOString() } : {}),
      };
    }
  }

  return {
    modelProvider: 'openai',
    sampledAtMs,
    limitId: pickStr(rl.limit_id, rl.limitId),
    limitName: pickStr(rl.limit_name, rl.limitName),
    planType: pickStr(rl.plan_type, rl.planType),
    primary,
    secondary,
    rateLimitReachedType: pickStr(rl.rate_limit_reached_type, rl.rateLimitReachedType),
    spendControlReached,
    ...(credits ? { credits } : {}),
    ...(individualLimit ? { individualLimit } : {}),
  };
}

export function codexRateLimitsToQuotaSnapshot(
  extracted: ExtractedCodexRateLimits,
  source = 'local_transcript',
): QuotaSnapshotItem | null {
  const { primary, secondary } = extracted;
  if (extracted.modelProvider !== 'openai' || (!primary && !secondary)) return null;

  const maxUsed = Math.max(primary?.usedPercent ?? 0, secondary?.usedPercent ?? 0);
  const roundedUsed = Math.min(100, Math.max(0, Math.round(maxUsed * 10) / 10));

  let status: QuotaSnapshotItem['status'] = 'normal';
  if (
    roundedUsed >= 100 ||
    Boolean(extracted.rateLimitReachedType) ||
    extracted.spendControlReached === true
  ) {
    status = 'exhausted';
  } else if (roundedUsed >= 80) {
    status = 'warning';
  }

  const detail: Record<string, unknown> = {
    providerMode: 'native',
    sampledAt: (extracted.sampledAtMs > 0 ? new Date(extracted.sampledAtMs) : new Date()).toISOString(),
  };
  if (extracted.planType) detail.planType = extracted.planType;
  if (extracted.limitId) detail.limitId = extracted.limitId;
  if (extracted.limitName) detail.limitName = extracted.limitName;
  if (extracted.rateLimitReachedType) detail.rateLimitReachedType = extracted.rateLimitReachedType;
  if (extracted.spendControlReached !== null) detail.spendControlReached = extracted.spendControlReached;
  if (extracted.credits) detail.credits = extracted.credits;
  if (extracted.individualLimit) detail.individualLimit = extracted.individualLimit;

  if (primary) {
    detail.primaryUsedPercent = primary.usedPercent;
    if (primary.windowDurationMins !== null) {
      detail.windowDurationMins = primary.windowDurationMins;
    }
    if (primary.resetAtIso) {
      detail.primaryResetAt = primary.resetAtIso;
    }
    const isShortOrDualWindow =
      primary.windowDurationMins === null || primary.windowDurationMins <= 360 || secondary !== null;
    if (isShortOrDualWindow) {
      detail.window5hPercent = primary.usedPercent;
      if (primary.resetAtIso) detail.window5hResetAt = primary.resetAtIso;
    }
  }

  if (secondary) {
    detail.secondaryUsedPercent = secondary.usedPercent;
    if (secondary.windowDurationMins !== null) {
      detail.secondaryWindowDurationMins = secondary.windowDurationMins;
    }
    if (secondary.resetAtIso) {
      detail.secondaryResetAt = secondary.resetAtIso;
    }
    const isSecondaryWeekly =
      (secondary.windowDurationMins !== null && secondary.windowDurationMins >= 7200) ||
      (primary?.windowDurationMins !== null && (primary?.windowDurationMins ?? 0) <= 360);
    if (isSecondaryWeekly) {
      detail.weeklyPercent = secondary.usedPercent;
      if (secondary.resetAtIso) detail.weeklyResetAt = secondary.resetAtIso;
    }
  }

  return {
    harness: 'codex',
    modelKey: 'codex-account',
    usedPercent: roundedUsed,
    status,
    resetAt: primary?.resetAtIso ?? secondary?.resetAtIso ?? undefined,
    source,
    detail,
  };
}

/**
 * Inspects a raw local CLI JSONL transcript (full or head+tail chunk) to determine:
 * 1. Exact latest event timestamp (bypasses stale Windows NTFS directory ModTime on open handles)
 * 2. Authoritative turn-in-progress state (Codex `task_started` vs `task_complete`/`turn_aborted`,
 *    or Claude/Droid pending tool calls / recent non-terminal activity)
 * 3. Whether any real user/assistant dialogue message is present.
 */
export function inspectTranscriptLiveState(
  harness: string,
  rawText: string,
  nowMs = Date.now(),
  headProvider?: string,
): TranscriptLiveState {
  let latestEventMs = 0;
  let hasDialogueMessages = false;

  // Codex turn lifecycle & live quota tracking
  let codexSeenLifecycle = false;
  let codexInTurn = false;
  let latestCodexRateLimits: ExtractedCodexRateLimits | null = null;
  let codexProvider = headProvider;

  // DSH turn lifecycle tracking
  let dshSeenLifecycle = false;
  let dshInTurn = false;

  // Antigravity IDE step lifecycle tracking
  let agySeenSteps = false;
  let agyInTurn = false;

  // Claude / Droid turn lifecycle tracking
  let openToolCalls = 0;
  let lastTerminalState: 'unknown' | 'active' | 'done' = 'unknown';

  const recordTs = (obj: Record<string, unknown>) => {
    const candidates = [obj.timestamp, obj.ts, obj.created_at, obj.time];
    for (const c of candidates) {
      const ms = parseTimestampMs(c);
      if (ms > latestEventMs) latestEventMs = ms;
    }
    if (obj.payload && typeof obj.payload === 'object' && !Array.isArray(obj.payload)) {
      const p = obj.payload as Record<string, unknown>;
      for (const c of [p.timestamp, p.ts]) {
        const ms = parseTimestampMs(c);
        if (ms > latestEventMs) latestEventMs = ms;
      }
    }
  };

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    recordTs(obj);

    const type = typeof obj.type === 'string' ? obj.type : '';
    const lineTs =
      parseTimestampMs(obj.timestamp) ||
      parseTimestampMs(obj.ts) ||
      parseTimestampMs(obj.created_at) ||
      parseTimestampMs(obj.time);

    if (harness === 'codex') {
      // Resolve provenance in file order. A new session resets even a previously
      // native provider. Never apply a later turn's metadata to earlier usage.
      if (type === 'session_meta' || type === 'turn_context') {
        const provider = codexModelProvider(obj, obj.payload);
        if (type === 'session_meta' || provider !== undefined) codexProvider = provider;
      }
      if (type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
        const payload = obj.payload as Record<string, unknown>;
        const pt = String(payload.type ?? '');
        if (pt === 'task_started' || pt === 'turn_started') {
          codexSeenLifecycle = true;
          codexInTurn = true;
        } else if (pt === 'task_complete' || pt === 'turn_aborted' || pt === 'turn_complete') {
          codexSeenLifecycle = true;
          codexInTurn = false;
        } else if (pt === 'token_count') {
          const extracted = extractCodexRateLimitsFromPayload(
            obj,
            lineTs || latestEventMs || 0,
            codexProvider,
          );
          if (
            extracted &&
            (!latestCodexRateLimits || extracted.sampledAtMs >= latestCodexRateLimits.sampledAtMs)
          ) {
            latestCodexRateLimits = extracted;
          }
        }
      } else if (type === 'response_item' && obj.payload && typeof obj.payload === 'object') {
        const p = obj.payload as Record<string, unknown>;
        const role = typeof p.role === 'string' ? p.role : '';
        if (role === 'user' || role === 'assistant') {
          hasDialogueMessages = true;
        }
        if (role === 'user' && !codexInTurn && lineTs > 0 && nowMs - lineTs < GENERIC_FALLBACK_ACTIVE_WINDOW_MS) {
          codexInTurn = true;
        }
      } else if (type === 'turn_context') {
        if (!codexInTurn && lineTs > 0 && nowMs - lineTs < GENERIC_FALLBACK_ACTIVE_WINDOW_MS) {
          codexInTurn = true;
        }
      }
      continue;
    }

    if (harness === 'dsh') {
      if (type === 'turn/start') {
        dshSeenLifecycle = true;
        dshInTurn = true;
      } else if (type === 'turn/end') {
        dshSeenLifecycle = true;
        dshInTurn = false;
      } else if (type === 'user/message') {
        const d = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
          ? (obj.data as Record<string, unknown>)
          : null;
        const src = d?.source && typeof d.source === 'object' && !Array.isArray(d.source)
          ? (d.source as Record<string, unknown>)
          : null;
        const srcKind = typeof src?.kind === 'string' ? src.kind.trim().toLowerCase() : '';
        if (!srcKind || srcKind === 'user') {
          hasDialogueMessages = true;
        }
      } else if (type === 'assistant/message') {
        hasDialogueMessages = true;
      }
      continue;
    }

    if (harness === 'antigravity' || (typeof obj.step_index === 'number' && typeof obj.source === 'string')) {
      const src = typeof obj.source === 'string' ? obj.source : '';
      if (src === 'USER_EXPLICIT' && type === 'USER_INPUT') {
        agySeenSteps = true;
        hasDialogueMessages = true;
        agyInTurn = true;
      } else if (
        src === 'MODEL' &&
        (type === 'PLANNER_RESPONSE' || type === 'MODEL_RESPONSE' || type === 'ASSISTANT_RESPONSE')
      ) {
        agySeenSteps = true;
        const hasTools = Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0;
        const hasContent = typeof obj.content === 'string' && obj.content.trim().length > 0;
        if (hasTools || hasContent) {
          hasDialogueMessages = true;
        }
        const statusStr = typeof obj.status === 'string' ? obj.status.toUpperCase() : '';
        if (hasTools || (statusStr && statusStr !== 'DONE')) {
          agyInTurn = true;
        } else if (hasContent) {
          agyInTurn = false;
        }
      } else if (src === 'MODEL' && type === 'GENERIC') {
        agySeenSteps = true;
        agyInTurn = true;
      }
      continue;
    }

    // Claude / Droid / generic JSONL
    if (type === 'result' || type === 'turn_complete' || type === 'session_end') {
      lastTerminalState = 'done';
      openToolCalls = 0;
      continue;
    }

    const msgObj =
      obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null;
    const role = typeof msgObj?.role === 'string' ? msgObj.role : typeof obj.role === 'string' ? obj.role : type;
    if (role === 'user' || role === 'assistant') {
      const content = msgObj ? msgObj.content : obj.content ?? obj.text ?? obj.prompt;
      let sawToolUse = false;
      let sawToolResult = false;
      let sawText = false;
      if (typeof content === 'string' && content.trim()) {
        sawText = true;
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== 'object') continue;
          const b = item as Record<string, unknown>;
          const bt = String(b.type ?? '');
          if (bt === 'tool_use') {
            sawToolUse = true;
            openToolCalls++;
          } else if (bt === 'tool_result') {
            sawToolResult = true;
            openToolCalls = Math.max(0, openToolCalls - 1);
          } else if (bt === 'text' || bt === 'input_text' || bt === 'output_text') {
            if (typeof b.text === 'string' && b.text.trim()) sawText = true;
          }
        }
      }
      if (sawText || sawToolUse || sawToolResult) {
        hasDialogueMessages = true;
      }
      const stopReason = typeof msgObj?.stop_reason === 'string' ? msgObj.stop_reason : '';
      if (role === 'user') {
        lastTerminalState = 'active';
      } else if (role === 'assistant') {
        if (stopReason === 'end_turn' || (!sawToolUse && openToolCalls === 0 && sawText)) {
          lastTerminalState = 'done';
        } else if (sawToolUse) {
          lastTerminalState = 'active';
        }
      }
    }
  }

  let turnInProgress: boolean | null = null;
  if (harness === 'codex') {
    if (codexSeenLifecycle) {
      turnInProgress =
        codexInTurn && (latestEventMs === 0 || nowMs - latestEventMs < CODEX_ACTIVE_TURN_LIVENESS_MS);
    } else if (latestEventMs > 0) {
      turnInProgress = nowMs - latestEventMs < GENERIC_FALLBACK_ACTIVE_WINDOW_MS;
    }
  } else if (harness === 'dsh') {
    if (dshSeenLifecycle) {
      turnInProgress =
        dshInTurn && (latestEventMs === 0 || nowMs - latestEventMs < 15 * 60 * 1000);
    } else if (latestEventMs > 0) {
      turnInProgress = nowMs - latestEventMs < GENERIC_FALLBACK_ACTIVE_WINDOW_MS;
    }
  } else if (harness === 'antigravity' && agySeenSteps) {
    turnInProgress =
      agyInTurn && (latestEventMs === 0 || nowMs - latestEventMs < 15 * 60 * 1000);
  } else if (lastTerminalState === 'done') {
    turnInProgress = false;
  } else if (latestEventMs > 0) {
    turnInProgress =
      nowMs - latestEventMs < CLAUDE_DROID_ACTIVE_WINDOW_MS ||
      (openToolCalls > 0 && nowMs - latestEventMs < CLAUDE_DROID_TOOL_LIVENESS_MS);
  }

  return {
    lastEventAt: latestEventMs > 0 ? new Date(latestEventMs) : null,
    turnInProgress,
    hasDialogueMessages,
    ...(latestCodexRateLimits ? { codexRateLimits: latestCodexRateLimits } : {}),
  };
}
