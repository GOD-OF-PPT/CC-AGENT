import type { CanonicalToolEventPayload } from '@cc-agent/protocol';

export interface DayAwareTime {
  short: string;
  full: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats an ISO timestamp with day-awareness:
 * - Today: `HH:mm`
 * - Same year, other day: `MM/DD HH:mm`
 * - Different year: `YYYY/MM/DD HH:mm`
 * Always provides a full `YYYY-MM-DD HH:mm:ss` string for hover tooltips.
 */
export function formatDayAwareTime(ts?: string, now: Date = new Date()): DayAwareTime | null {
  if (!ts) return null;
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;

  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const full = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hhmm}:${pad2(d.getSeconds())}`;

  const sameYear = d.getFullYear() === now.getFullYear();
  const sameDay = sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();

  if (sameDay) {
    return { short: hhmm, full };
  }
  if (sameYear) {
    return { short: `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${hhmm}`, full };
  }
  return { short: `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${hhmm}`, full };
}

/**
 * Formats elapsed duration between two timestamps (`>= 1s`).
 * Returns `"8s"` under 60s, `"1m 15s"` for `>= 60s`, or `null` if invalid or `< 1s`.
 */
export function formatDurationBetween(startTs?: string, endTs?: string): string | null {
  if (!startTs || !endTs) return null;
  const s = Date.parse(startTs);
  const e = Date.parse(endTs);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  const diffSec = Math.floor((e - s) / 1000);
  if (diffSec < 1) return null;
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const rem = diffSec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function compactBasename(rawPath: string): string {
  const norm = rawPath.replace(/\\/g, '/').trim();
  const parts = norm.split('/').filter(Boolean);
  if (parts.length <= 2) return norm;
  return parts.slice(-2).join('/');
}

/**
 * Builds a natural-language Chinese summary sentence for a tool run, modeled after
 * Orca's `nativeChatToolRunSentence` and T3 Code's `work-log/presentation.ts`.
 */
export function buildNaturalToolGroupSentence(
  items: ReadonlyArray<{
    kind: 'tool' | 'reasoning';
    text: string;
    toolMeta?: CanonicalToolEventPayload;
  }>,
  opts: { live?: boolean } = {},
): string {
  const toolItems = items.filter((it) => it.kind !== 'reasoning');
  if (toolItems.length === 0) {
    return opts.live ? '正在思考…' : '已完成思考';
  }

  // Single tool: exact command/file target is more recognizable than a generic bucket count
  if (toolItems.length === 1) {
    const only = toolItems[0]!;
    const meta = only.toolMeta;
    const cat = (meta?.category ?? 'other').toLowerCase();
    const target = meta?.filePath
      ? compactBasename(meta.filePath)
      : meta?.command
        ? meta.command.trim().slice(0, 64)
        : (meta?.summary || only.text || meta?.toolName || '工具').trim();

    if (cat === 'read') return `${opts.live ? '正在读取' : '读取'} ${target}`;
    if (cat === 'edit' || cat === 'write') return `${opts.live ? '正在修改' : '修改'} ${target}`;
    if (cat === 'command' || cat === 'exec') return `${opts.live ? '正在执行' : '执行'} ${target}`;
    if (cat === 'search' || cat === 'grep' || cat === 'glob') {
      return `${opts.live ? '正在检索' : '检索'} ${target}`;
    }
    if (cat === 'web') return `${opts.live ? '正在搜索网页' : '搜索网页'} ${target}`;
    if (cat === 'wait') return opts.live ? '正在等待聊天…' : (meta?.summary || '已等待聊天');
    if (cat === 'collab') return meta?.summary || (opts.live ? '正在协同子会话…' : '已协同子会话');
    return target;
  }

  const readFiles = new Set<string>();
  let readFallback = 0;
  const editFiles = new Set<string>();
  let editFallback = 0;
  let commandCount = 0;
  let searchCount = 0;
  let webCount = 0;
  let waitCount = 0;
  let collabCount = 0;
  let otherCount = 0;

  for (const item of toolItems) {
    const meta = item.toolMeta;
    const cat = (meta?.category ?? 'other').toLowerCase();
    const fp = meta?.filePath?.trim();
    if (cat === 'read') {
      if (fp) readFiles.add(fp);
      else readFallback++;
    } else if (cat === 'edit' || cat === 'write') {
      if (fp) editFiles.add(fp);
      else editFallback++;
    } else if (cat === 'command' || cat === 'exec') {
      commandCount++;
    } else if (cat === 'search' || cat === 'grep' || cat === 'glob') {
      searchCount++;
    } else if (cat === 'web') {
      webCount++;
    } else if (cat === 'wait') {
      waitCount++;
    } else if (cat === 'collab') {
      collabCount++;
    } else {
      otherCount++;
    }
  }

  const readTotal = readFiles.size + readFallback;
  const editTotal = editFiles.size + editFallback;
  if (
    waitCount > 0 &&
    readTotal === 0 &&
    editTotal === 0 &&
    searchCount === 0 &&
    commandCount === 0 &&
    webCount === 0 &&
    collabCount === 0 &&
    otherCount === 0
  ) {
    return opts.live ? '正在等待聊天…' : '已等待聊天';
  }

  const clauses: string[] = [];

  if (readTotal > 0) clauses.push(`读取 ${readTotal} 个文件`);
  if (editTotal > 0) clauses.push(`修改 ${editTotal} 个文件`);
  if (searchCount > 0) clauses.push(`检索 ${searchCount} 次`);
  if (commandCount > 0) clauses.push(`执行 ${commandCount} 条命令`);
  if (webCount > 0) clauses.push(`网页搜索 ${webCount} 次`);
  if (collabCount > 0) clauses.push(`协同子会话 ${collabCount} 次`);
  if (waitCount > 0) clauses.push(`等待聊天 ${waitCount} 次`);
  if (otherCount > 0) clauses.push(`调用 ${otherCount} 个工具`);

  if (clauses.length === 0) {
    return opts.live ? `正在执行 ${toolItems.length} 项操作…` : `已执行 ${toolItems.length} 项操作`;
  }

  let body: string;
  if (clauses.length === 1) {
    body = clauses[0]!;
  } else if (clauses.length === 2) {
    body = `${clauses[0]}并${clauses[1]}`;
  } else {
    body = `${clauses.slice(0, -1).join('、')}并${clauses[clauses.length - 1]}`;
  }

  return opts.live ? `正在${body}…` : `已${body}`;
}

export interface InlineDiffLine {
  kind: 'add' | 'del' | 'hunk' | 'ctx';
  text: string;
}

export const MAX_INLINE_DIFF_LINES = 160;

/**
 * Extracts unified diff lines (`@@`, `+`, `-`, context) from a tool output or
 * JSON `{ old_string, new_string }` edit payload for inline syntax-colored diff rendering.
 */
export function extractInlineDiffLines(
  meta?: CanonicalToolEventPayload,
  rawText?: string,
): InlineDiffLine[] | null {
  const src = (rawText || meta?.outputPreview || '').replace(/\r\n/g, '\n').trim();
  if (!src) return null;

  // 1. Unified diff detection (`@@ ... @@` or `---`/`+++` header with +/- lines)
  const lines = src.split('\n');
  const hasHunkHeader = lines.some((ln) => /^@@\s+-\d+/.test(ln));
  const hasDiffFileHeaders =
    lines.some((ln) => ln.startsWith('--- ')) && lines.some((ln) => ln.startsWith('+++ '));

  if (hasHunkHeader || hasDiffFileHeaders) {
    const out: InlineDiffLine[] = [];
    let changeLines = 0;
    for (const ln of lines) {
      if (out.length >= MAX_INLINE_DIFF_LINES) break;
      if (ln.startsWith('diff --git ') || ln.startsWith('index ') || ln.startsWith('--- ') || ln.startsWith('+++ ')) {
        continue;
      }
      if (ln.startsWith('@@')) {
        out.push({ kind: 'hunk', text: ln });
      } else if (ln.startsWith('+')) {
        out.push({ kind: 'add', text: ln });
        changeLines++;
      } else if (ln.startsWith('-')) {
        out.push({ kind: 'del', text: ln });
        changeLines++;
      } else {
        out.push({ kind: 'ctx', text: ln });
      }
    }
    if (changeLines > 0) return out;
  }

  // 2. JSON `{ old_string, new_string }` fallback for Edit tool payloads
  if (src.startsWith('{') && src.endsWith('}') && src.includes('old_string') && src.includes('new_string')) {
    try {
      const parsed = JSON.parse(src) as Record<string, unknown>;
      const oldStr = typeof parsed.old_string === 'string' ? parsed.old_string : '';
      const newStr = typeof parsed.new_string === 'string' ? parsed.new_string : '';
      if (oldStr || newStr) {
        const out: InlineDiffLine[] = [];
        for (const l of oldStr.replace(/\r\n/g, '\n').split('\n')) {
          if (out.length >= MAX_INLINE_DIFF_LINES) break;
          if (oldStr) out.push({ kind: 'del', text: `- ${l}` });
        }
        for (const l of newStr.replace(/\r\n/g, '\n').split('\n')) {
          if (out.length >= MAX_INLINE_DIFF_LINES) break;
          if (newStr) out.push({ kind: 'add', text: `+ ${l}` });
        }
        if (out.length > 0) return out;
      }
    } catch {
      // ignore non-JSON
    }
  }

  return null;
}

export interface ClassifiedTimelineError {
  headline: string;
  detail: string | null;
  kind: 'rate_limit' | 'invalid_model' | 'interrupted' | 'general';
}

/**
 * Classifies raw CLI/API error text into a concise 1-line diagnosis plus optional
 * collapsible raw detail, enabling structured error recovery cards.
 */
export function classifyTimelineError(rawText: string): ClassifiedTimelineError {
  const cleaned = (rawText || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) {
    return { headline: '执行过程中发生未知错误', detail: null, kind: 'general' };
  }

  const lower = cleaned.toLowerCase();
  const lines = cleaned.split('\n').map((l) => l.trim()).filter(Boolean);
  const firstLine = lines[0] ?? cleaned;
  const hasDetail = lines.length > 1 || cleaned.length > 140;

  if (
    /\b429\b/.test(lower) ||
    lower.includes('rate limit') ||
    lower.includes('rate_limit') ||
    lower.includes('quota') ||
    lower.includes('too many requests')
  ) {
    return {
      headline: '触发模型速率或配额限制，可稍后重试或切换其他模型',
      detail: cleaned,
      kind: 'rate_limit',
    };
  }

  const isDeprecatedOrMissingModel =
    lower.includes('is deprecated') ||
    lower.includes('no longer available') ||
    lower.includes('switch to an available model') ||
    lower.includes('model_not_found') ||
    lower.includes('does not exist or you do not have access');
  if (
    isDeprecatedOrMissingModel ||
    lower.includes('invalid model') ||
    lower.includes('available built-in models') ||
    lower.includes('model not found') ||
    lower.includes('unsupported model')
  ) {
    if (isDeprecatedOrMissingModel) {
      const unescaped = cleaned.replace(/\\"/g, '"');
      const detailMatch = unescaped.match(/"detail"\s*:\s*"([^"]+)"/);
      const shortDetail = detailMatch?.[1]?.trim();
      return {
        headline: shortDetail
          ? `当前所选模型已停用或不可用（${shortDetail}），请切换可用模型后重试`
          : '当前所选模型已停用或不可用，请切换可用模型后重试',
        detail: cleaned,
        kind: 'invalid_model',
      };
    }
    return {
      headline: '当前所选模型不被宿主机 CLI 支持，请切换可用模型后重试',
      detail: cleaned,
      kind: 'invalid_model',
    };
  }

  if (
    lower.includes('interrupted') ||
    lower.includes('aborted') ||
    lower.includes('cancelled') ||
    lower.includes('canceled') ||
    lower.includes('signal: killed')
  ) {
    return {
      headline: '本轮执行已中断，可点击重试继续',
      detail: hasDetail ? cleaned : null,
      kind: 'interrupted',
    };
  }

  const upstreamCodeMatch = cleaned.match(/\b(500|502|503|504|520|521|522|524)\b/);
  const isUpstreamUnavailable =
    Boolean(upstreamCodeMatch) ||
    lower.includes('tunnel unavailable') ||
    lower.includes('service unavailable') ||
    lower.includes('bad gateway') ||
    lower.includes('gateway timeout') ||
    lower.includes('overloaded_error') ||
    lower.includes('econnreset') ||
    lower.includes('econnrefused');
  if (isUpstreamUnavailable) {
    const code = upstreamCodeMatch?.[1];
    const reasonLabel = lower.includes('tunnel unavailable')
      ? 'Tunnel Unavailable'
      : lower.includes('bad gateway')
        ? 'Bad Gateway'
        : lower.includes('gateway timeout')
          ? 'Gateway Timeout'
          : lower.includes('service unavailable')
            ? 'Service Unavailable'
            : lower.includes('overloaded')
              ? 'Overloaded'
              : null;
    const tag = code && reasonLabel ? `${code} - ${reasonLabel}` : code ? `HTTP ${code}` : reasonLabel;
    return {
      headline: tag
        ? `上游模型服务暂时不可用（${tag}），可点击重试或切换模型`
        : '上游模型服务暂时不可用，可点击重试或切换模型',
      detail: cleaned,
      kind: 'general',
    };
  }

  const concise = firstLine.length > 130 ? `${firstLine.slice(0, 130)}…` : firstLine;
  return {
    headline: concise,
    detail: hasDetail ? cleaned : null,
    kind: 'general',
  };
}
