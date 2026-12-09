import type { CanonicalToolEventPayload, QuotaSnapshotItem } from '@cc-agent/protocol';

export const TRANSCRIPT_PARSER_VERSION = 3;

export interface ExternalPreviewImage {
  mimeType: string;
  dataUrl: string;
}

export interface ExternalPreviewMessage {
  id?: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  text: string;
  timestamp?: string;
  images?: ExternalPreviewImage[];
  toolMeta?: CanonicalToolEventPayload;
}

export interface ExternalContextMeta {
  hasAgentsMd?: boolean;
  hasClaudeMd?: boolean;
  shell?: string;
  detectedModel?: string;
  detectedEffort?: string;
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
    cleaned.push({ ...m, text: nextText });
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
      // e.g. apply_patch raw text input
    }
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    obj = rawArgs as Record<string, unknown>;
  }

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
  const query = pickStr('query', 'pattern', 'Query', 'q');
  let category = command ? 'command' : classifyToolCategory(toolName);

  let summary = toolName;
  if (command) {
    summary = command.length > 140 ? `${command.slice(0, 140)}…` : command;
  } else if (filePath) {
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
      // Codex JS REPL `exec` code-mode string extraction
      const cmdMatch = trimmedArgs.match(/(?:cmd|command|CommandLine)\s*:\s*["'`]([^"'`\r\n]{2,200})["'`]/);
      const pathMatch = trimmedArgs.match(/(?:file_path|filePath|path|target_file)\s*:\s*["'`]([^"'`\r\n]{2,180})["'`]/);
      const mcpMatch = trimmedArgs.match(/\b(mcp__[a-zA-Z0-9_]+)\b/);
      if (cmdMatch?.[1]) {
        command = cmdMatch[1].trim();
        category = 'command';
        summary = command.length > 140 ? `${command.slice(0, 140)}…` : command;
      } else if (/mcp__codex_app__update_running_summary/.test(trimmedArgs)) {
        category = 'other';
        summary = '更新运行进度摘要';
      } else if (mcpMatch?.[1]) {
        category = 'mcp';
        summary = mcpMatch[1];
      } else if (pathMatch?.[1]) {
        filePath = pathMatch[1].trim();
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

  return {
    toolName,
    category,
    summary: redactSecrets(summary),
    ...(callId ? { callId } : {}),
    ...(command ? { command: redactSecrets(command.slice(0, 400)) } : {}),
    ...(filePath ? { filePath } : {}),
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

    if (type === 'text' || type === 'input_text' || type === 'output_text') {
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
  const contextMeta: ExternalContextMeta = {};
  let inferredTitle: string | undefined;
  let inferredCwd: string | undefined;

  const setCwd = (cand: string) => {
    if (!inferredCwd && cand.trim()) inferredCwd = cand.trim();
  };

  const pushDialogue = (
    role: 'user' | 'assistant',
    rawContent: string,
    timestamp?: string,
    images?: ExternalPreviewImage[],
  ) => {
    const trimmed = rawContent.trim();
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!trimmed && !hasImages) return;
    const redacted = trimmed ? redactSecrets(trimmed) : '';
    const bounded = redacted.length > 32_000 ? `${redacted.slice(0, 32_000)}\n…(已截断)` : redacted;

    // Deduplicate identical recent turn emitted by both response_item and event_msg
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 4); i--) {
      const prev = messages[i];
      if (prev.role === role && prev.text === bounded) {
        if (hasImages && (!prev.images || prev.images.length === 0)) {
          prev.images = images;
        }
        return;
      }
    }

    messages.push({
      role,
      text: bounded,
      timestamp,
      ...(hasImages ? { images } : {}),
    });
    if (role === 'user' && !inferredTitle && trimmed) {
      const cand = cleanTitleCandidate(trimmed);
      if (cand) inferredTitle = cand;
    }
  };

  const pushToolCall = (meta: CanonicalToolEventPayload, timestamp?: string) => {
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

  const attachToolResult = (callId: string | undefined, outputPreview: string, isError?: boolean) => {
    if (callId && toolIndexByCallId.has(callId)) {
      const idx = toolIndexByCallId.get(callId)!;
      const target = messages[idx];
      if (target?.toolMeta) {
        target.toolMeta = {
          ...target.toolMeta,
          outputPreview: outputPreview || target.toolMeta.outputPreview,
          ...(isError ? { isError: true } : {}),
        };
      }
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

  const processRecord = (obj: Record<string, unknown>) => {
    if (typeof obj.cwd === 'string') setCwd(obj.cwd);
    const ts =
      typeof obj.timestamp === 'string'
        ? obj.timestamp
        : typeof obj.createdAt === 'string'
          ? obj.createdAt
          : undefined;
    const type = typeof obj.type === 'string' ? obj.type : '';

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
      return;
    }

    // Codex session_meta & turn_context metadata extraction
    if (type === 'session_meta' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      if (typeof payload.cwd === 'string') setCwd(payload.cwd);
      if (typeof payload.model === 'string' && payload.model.trim()) {
        contextMeta.detectedModel = payload.model.trim();
      }
      return;
    }
    if (type === 'turn_context' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      if (typeof payload.cwd === 'string') setCwd(payload.cwd);
      if (typeof payload.model === 'string' && payload.model.trim()) {
        contextMeta.detectedModel = payload.model.trim();
      }
      const eff =
        typeof payload.effort === 'string'
          ? payload.effort
          : typeof payload.reasoning_effort === 'string'
            ? payload.reasoning_effort
            : '';
      if (eff.trim()) contextMeta.detectedEffort = eff.trim();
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
          if (text || images.length > 0) {
            pushDialogue(rawRole, text, ts, images);
          }
          for (const tc of toolCalls) pushToolCall(tc, ts);
          for (const tr of toolResults) attachToolResult(tr.callId, tr.outputPreview, tr.isError);
        }
      } else if (pType === 'function_call' || pType === 'custom_tool_call') {
        const name = typeof payload.name === 'string' ? payload.name : 'tool';
        const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
        const rawArgs = payload.arguments ?? payload.input;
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
        attachToolResult(callId, preview, isErr);
      }
      return;
    }

    // Codex event_msg (pure dialogue turns)
    if (type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
      const payload = obj.payload as Record<string, unknown>;
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'user_message' && typeof payload.message === 'string') {
        const clean = sanitizeDialogueBlock(payload.message, contextMeta, setCwd);
        if (clean) pushDialogue('user', clean, ts);
      } else if (pType === 'agent_message' && typeof payload.message === 'string') {
        const clean = sanitizeDialogueBlock(payload.message, contextMeta, setCwd);
        if (clean) pushDialogue('assistant', clean, ts);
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

  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        processRecord(obj as Record<string, unknown>);
      }
    } catch {
      // Ignore malformed/partial lines (e.g., if truncated)
    }
  }

  void harness;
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

export interface ExtractedCodexRateLimits {
  sampledAtMs: number;
  limitId: string | null;
  limitName: string | null;
  planType: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  rateLimitReachedType: string | null;
  spendControlReached: boolean | null;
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
  /^(?:(?:Claude|Codex|Droid)\s+Session\s+[A-Za-z0-9_-]+|Antigravity\s+Conversation\s+[A-Za-z0-9_-]+)$/i;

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

function extractCodexRateLimitsFromPayload(
  payload: Record<string, unknown>,
  sampledAtMs: number,
): ExtractedCodexRateLimits | null {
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

  return {
    sampledAtMs,
    limitId: pickStr(rl.limit_id, rl.limitId),
    limitName: pickStr(rl.limit_name, rl.limitName),
    planType: pickStr(rl.plan_type, rl.planType),
    primary,
    secondary,
    rateLimitReachedType: pickStr(rl.rate_limit_reached_type, rl.rateLimitReachedType),
    spendControlReached,
  };
}

export function codexRateLimitsToQuotaSnapshot(
  extracted: ExtractedCodexRateLimits,
  source = 'local_transcript',
): QuotaSnapshotItem | null {
  const { primary, secondary } = extracted;
  if (!primary && !secondary) return null;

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
    sampledAt: (extracted.sampledAtMs > 0 ? new Date(extracted.sampledAtMs) : new Date()).toISOString(),
  };
  if (extracted.planType) detail.planType = extracted.planType;
  if (extracted.limitId) detail.limitId = extracted.limitId;
  if (extracted.limitName) detail.limitName = extracted.limitName;
  if (extracted.rateLimitReachedType) detail.rateLimitReachedType = extracted.rateLimitReachedType;
  if (extracted.spendControlReached !== null) detail.spendControlReached = extracted.spendControlReached;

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
): TranscriptLiveState {
  let latestEventMs = 0;
  let hasDialogueMessages = false;

  // Codex turn lifecycle & live quota tracking
  let codexSeenLifecycle = false;
  let codexInTurn = false;
  let latestCodexRateLimits: ExtractedCodexRateLimits | null = null;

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
          const extracted = extractCodexRateLimitsFromPayload(payload, lineTs || latestEventMs || 0);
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
