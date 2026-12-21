/**
 * Utilities for merging, normalizing, and summarizing streamed/historical AI reasoning blocks.
 * - Preserves streaming token chunks while inserting clean paragraph breaks between non-delta chunks.
 * - Separates glued Markdown phase headers (`...sentence.**Next Phase**`) outside fenced code blocks.
 * - Tracks the **latest** reasoning phase headline (not stuck on the first heading) and returns `null`
 *   when empty so completed reasoning rows never leak "等待模型响应…".
 */

export interface ReasoningSummary {
  latestHeadline: string | null;
  steps: string[];
  hasContent: boolean;
}

const MAX_HEADLINE_CHARS = 80;
const MAX_STEPS = 12;

/**
 * Safely appends an incoming reasoning event chunk to an existing reasoning block.
 * Inserts a `\n\n` boundary when concatenating non-delta blocks lacking a trailing newline.
 */
export function appendReasoningChunk(prev: string, next: string, isDelta?: boolean): string {
  if (!next) return prev;
  if (!prev) return next;
  if (isDelta) return prev + next;
  const needsBreak = !/\n\s*$/.test(prev) && !/^\s*\n/.test(next);
  return needsBreak ? `${prev}\n\n${next}` : prev + next;
}

function cleanHeadlineText(raw: string): string {
  const cleaned = raw
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*\-\s\d.)]+(?=\S)/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > MAX_HEADLINE_CHARS
    ? `${cleaned.slice(0, MAX_HEADLINE_CHARS)}…`
    : cleaned;
}

/**
 * Normalizes raw model reasoning text into well-structured Markdown for readable rendering:
 * - Preserves fenced code blocks (` ``` ` / `~~~`) untouched.
 * - Splits glued sentence-ending bold phase titles (`。**下一步**` or `.**Checking auth**`)
 *   into standalone paragraph headers so phases stand out visually.
 * - Ensures a newline after standalone leading `**Phase Title**` headers when text immediately follows
 *   without punctuation separation.
 */
export function normalizeReasoningMarkdown(raw: string): string {
  if (!raw) return '';
  const unified = raw.replace(/\r\n/g, '\n');
  const lines = unified.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar = '';

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    // Separate glued bold phase headings that immediately follow sentence-ending punctuation
    // e.g. `finished inspecting routes.**Planning fix**Now updating...`
    let processed = line.replace(
      /([。！？.!?：:;；\)）\]】])\s*(\*\*[^*\n]{2,100}\*\*)/g,
      '$1\n\n$2',
    );
    // Also separate a standalone leading bold heading immediately followed by prose on the same line
    // (when not followed by punctuation like `:` or `，` indicating an inline bold lead-in term)
    processed = processed.replace(
      /(^|\n)(\*\*[^*\n]{2,100}\*\*)(?=\s*[A-Z\u4e00-\u9fff])/g,
      (full, prefix: string, boldTitle: string, offset: number, str: string) => {
        const afterIdx = offset + full.length;
        const rest = str.slice(afterIdx);
        // Only split when the bold segment looks like a phase title (no trailing colon inside/outside)
        if (/[:：]\*\*$/.test(boldTitle) || /^\s*[:：，,、]/.test(rest)) {
          return full;
        }
        return `${prefix}${boldTitle}\n`;
      },
    );

    out.push(processed);
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extracts structured phase steps and the latest active headline from reasoning text.
 * Uses global scanning outside fenced code blocks so live streams always surface the
 * **most recent** thinking phase rather than staying frozen on the initial headline.
 */
export function extractReasoningSummary(raw?: string | null): ReasoningSummary {
  if (!raw) {
    return { latestHeadline: null, steps: [], hasContent: false };
  }
  const normalized = normalizeReasoningMarkdown(raw);
  if (!normalized) {
    return { latestHeadline: null, steps: [], hasContent: false };
  }

  const lines = normalized.split('\n');
  const steps: string[] = [];
  const seenSteps = new Set<string>();
  let inFence = false;
  let fenceChar = '';
  let lastMeaningfulLine = '';

  const pushStep = (candidate: string) => {
    const cleaned = cleanHeadlineText(candidate);
    if (!cleaned || cleaned.length < 2) return;
    const key = cleaned.toLowerCase();
    if (seenSteps.has(key)) {
      // Keep order fresh if repeated at the end
      return;
    }
    seenSteps.add(key);
    if (steps.length < MAX_STEPS) {
      steps.push(cleaned);
    } else {
      // Replace tail to ensure latest phase is represented when > MAX_STEPS
      steps[steps.length - 1] = cleaned;
    }
  };

  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;

    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Markdown heading (`# ...`, `## ...`, `### ...`)
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch?.[1]) {
      pushStep(headingMatch[1]);
      lastMeaningfulLine = headingMatch[1];
      continue;
    }

    // 2. Bold phase title(s) (`**...**`)
    const boldMatches = Array.from(trimmed.matchAll(/\*\*([^*\n]{2,100})\*\*/g));
    if (boldMatches.length > 0) {
      for (const bm of boldMatches) {
        if (bm[1]) pushStep(bm[1]);
      }
    }

    // Track last meaningful prose line for fallback when no explicit bold/heading exists
    if (!/^[-*_]{3,}$/.test(trimmed)) {
      lastMeaningfulLine = trimmed;
    }
  }

  const latestHeadline =
    steps.length > 0
      ? steps[steps.length - 1]!
      : cleanHeadlineText(lastMeaningfulLine) || null;

  return {
    latestHeadline,
    steps,
    hasContent: true,
  };
}
