import type { FileSearchMatch } from '../../../lib/api';

export type ComposerTriggerKind = '@' | '/' | '$';

export interface ActiveComposerTrigger {
  trigger: ComposerTriggerKind;
  query: string;
  /** Inclusive index of trigger character ('@' | '/' | '$') */
  start: number;
  /** Exclusive end index (matches caret) */
  end: number;
}

const TRIGGER_BOUNDARY_RE =
  /[\s`,;:!?()[\]{}<>"'|·–—‘’‚‛“”„‟…\u3000-\u303F\uFF01-\uFF03\uFF05-\uFF0E\uFF1A-\uFF1F\uFF3B-\uFF40\uFF5B-\uFF65]/;
const IDENTIFIER_BEFORE_TRIGGER_RE = /[A-Za-z0-9._+-]/;
const AT_TRAILING_TOKEN_RE = /[A-Za-z0-9._/\\+-]/;
const COMMAND_TRAILING_TOKEN_RE = /[A-Za-z0-9._-]/;

/**
 * Inspect `text` around `caret` to detect an active inline trigger token:
 * - `@` (or `＠`) and `$` (or `￥` / `＄`) may appear at index 0, after whitespace, or after
 *   CJK / punctuation boundaries (anything other than `[A-Za-z0-9._+-]`, so emails like
 *   `dev@example.com` stay excluded while `请看@src` and `请看（@src）` work).
 * - `$` / `￥` followed purely by numbers (e.g. `$100`, `￥50.00`) is ignored as currency.
 * - `/` (or `／`) must appear at the start of a line (index 0 or immediately after `\n`)
 *   and must not contain another `/` (so Unix paths like `/Users/foo/bar` are ignored).
 * - `end` extends only across remaining ASCII path/slug characters of the same token so
 *   selecting an item mid-sentence never swallows trailing CJK punctuation or prose.
 */
export function detectTriggerAtCaret(text: string, caret: number): ActiveComposerTrigger | null {
  const clampedCaret = Math.max(0, Math.min(caret, text.length));
  const prefix = text.slice(0, clampedCaret);

  // Scan back to the nearest whitespace/newline or punctuation delimiter boundary
  let segmentStart = clampedCaret;
  while (segmentStart > 0 && !TRIGGER_BOUNDARY_RE.test(prefix[segmentStart - 1]!)) {
    segmentStart -= 1;
  }

  if (segmentStart >= clampedCaret) {
    return null;
  }

  const normalizeTrigger = (raw: string | undefined): ComposerTriggerKind | null => {
    if (raw === '@' || raw === '＠') return '@';
    if (raw === '$' || raw === '￥' || raw === '＄') return '$';
    if (raw === '/' || raw === '／') return '/';
    return null;
  };

  let tokenStart = -1;
  let ch: ComposerTriggerKind | null = null;

  // Scan backward inside [segmentStart, clampedCaret) for the trigger closest to caret:
  // - `@`/`$` are valid at start of text, after whitespace/punctuation, or after CJK (`请看@src`, `用$tdd`)
  // - `/` is valid only at start of line (index 0 or immediately after `\n`)
  for (let i = clampedCaret - 1; i >= segmentStart; i--) {
    const candidate = normalizeTrigger(prefix[i]);
    if (!candidate) continue;
    if (candidate === '@' || candidate === '$') {
      if (i === 0 || !IDENTIFIER_BEFORE_TRIGGER_RE.test(prefix[i - 1]!)) {
        tokenStart = i;
        ch = candidate;
        break;
      }
    } else if (candidate === '/') {
      if (i === 0 || prefix[i - 1] === '\n') {
        tokenStart = i;
        ch = '/';
        break;
      }
    }
  }

  if (tokenStart < 0 || !ch) {
    return null;
  }

  const query = prefix.slice(tokenStart + 1, clampedCaret);

  if (ch === '@' || ch === '$') {
    // Disallow backticks inside trigger token (e.g. inline code)
    if (query.includes('`')) return null;
  } else if (ch === '/') {
    // `/` is only valid at start of line and must not contain another `/` (Unix paths like `/Users/foo`)
    if (query.includes('/') || query.includes('／')) return null;
  }

  // Extend end only across the remaining ASCII identifier/path tail of the same token
  // so mid-sentence selection never swallows trailing punctuation or CJK prose.
  const trailingRe = ch === '@' ? AT_TRAILING_TOKEN_RE : COMMAND_TRAILING_TOKEN_RE;
  let tokenEnd = clampedCaret;
  while (tokenEnd < text.length && trailingRe.test(text[tokenEnd]!)) {
    tokenEnd += 1;
  }
  while (tokenEnd > clampedCaret && text[tokenEnd - 1] === '.') {
    tokenEnd -= 1;
  }

  if (ch === '$') {
    // Ignore currency amounts like `$100` or `￥50.5` (including mid-amount caret `$|100`)
    const fullToken = text.slice(tokenStart + 1, tokenEnd);
    if (/^\d+(?:\.\d+)?$/.test(query) || /^\d+(?:\.\d+)?$/.test(fullToken)) {
      return null;
    }
  } else if (ch === '/') {
    if (text[tokenEnd] === '/' || text[tokenEnd] === '／') {
      return null;
    }
  }

  return {
    trigger: ch,
    query,
    start: tokenStart,
    end: tokenEnd,
  };
}

/**
 * Replace `[start, end)` in `text` with `insertion` and return both the next
 * string and the resulting caret offset. When removing a token (`insertion === ''`),
 * collapses duplicate spaces cleanly while preserving surrounding prose.
 */
export function replaceRange(
  text: string,
  start: number,
  end: number,
  insertion: string,
): { text: string; caret: number } {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  const before = text.slice(0, safeStart);
  const after = text.slice(safeEnd);

  if (insertion.length > 0) {
    return {
      text: `${before}${insertion}${after}`,
      caret: safeStart + insertion.length,
    };
  }

  // Removing a trigger token cleanly
  if (before.endsWith(' ') && after.startsWith(' ')) {
    return {
      text: `${before}${after.slice(1)}`,
      caret: before.length,
    };
  }
  if (before.length === 0 && after.startsWith(' ')) {
    const trimmedAfter = after.replace(/^ +/, '');
    return {
      text: trimmedAfter,
      caret: 0,
    };
  }
  return {
    text: `${before}${after}`,
    caret: safeStart,
  };
}

/**
 * Derive matching folder candidates from explicit directory hits (`isDir`)
 * and unique parent directories of file paths, sorted by relevance.
 */
export function extractFolderCandidates(
  filePaths: string[],
  remoteHits: FileSearchMatch[] | null | undefined,
  query: string,
  limit = 6,
): string[] {
  const qLow = query.trim().toLowerCase();
  const folderSet = new Set<string>();

  const addParentDirs = (relPath: string) => {
    const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    if (!cleaned) return;
    const parts = cleaned.split('/');
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (dir) folderSet.add(dir);
    }
  };

  if (Array.isArray(remoteHits)) {
    for (const hit of remoteHits) {
      if (!hit?.path) continue;
      if (hit.isDir) {
        const cleaned = hit.path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (cleaned) folderSet.add(cleaned);
      } else {
        addParentDirs(hit.path);
      }
    }
  }

  for (const p of filePaths) {
    addParentDirs(p);
  }

  const matched = Array.from(folderSet).filter((dir) => {
    if (!qLow) return true;
    return dir.toLowerCase().includes(qLow);
  });

  matched.sort((a, b) => {
    if (qLow) {
      const aBase = (a.split('/').pop() ?? a).toLowerCase();
      const bBase = (b.split('/').pop() ?? b).toLowerCase();
      const aScore = aBase === qLow ? 3 : aBase.startsWith(qLow) ? 2 : aBase.includes(qLow) ? 1 : 0;
      const bScore = bBase === qLow ? 3 : bBase.startsWith(qLow) ? 2 : bBase.includes(qLow) ? 1 : 0;
      if (aScore !== bScore) return bScore - aScore;
    }
    const aDepth = (a.match(/\//g) ?? []).length;
    const bDepth = (b.match(/\//g) ?? []).length;
    if (aDepth !== bDepth) return aDepth - bDepth;
    return a.localeCompare(b);
  });

  return matched.slice(0, limit);
}

/**
 * Detect Codex Desktop-style leading `!` (or Chinese fullwidth `！`) single-line host
 * shell command mode (e.g. `!git status`, `!pnpm test`), ignoring Markdown image syntax
 * `![alt](...)` and multi-line prose blocks that happen to begin with `!`.
 */
export function parseLeadingShellCommand(text: string): { isShellMode: boolean; command: string } {
  if ((!text.startsWith('!') && !text.startsWith('！')) || text.startsWith('![')) {
    return { isShellMode: false, command: '' };
  }
  const trimmedEnd = text.trimEnd();
  if (trimmedEnd.includes('\n')) {
    return { isShellMode: false, command: '' };
  }
  return {
    isShellMode: true,
    command: trimmedEnd.slice(1).trim(),
  };
}
