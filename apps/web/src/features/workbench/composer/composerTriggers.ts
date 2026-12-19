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

/**
 * Inspect only `text.slice(0, caret)` to detect an active inline trigger token:
 * - `@` and `$` must appear at index 0 or immediately after whitespace (`\s`),
 *   followed by zero or more non-whitespace, non-backtick characters up to `caret`.
 * - `/` must appear at the start of a line (index 0 or immediately after `\n`),
 *   followed by zero or more non-whitespace characters up to `caret`.
 */
export function detectTriggerAtCaret(text: string, caret: number): ActiveComposerTrigger | null {
  const clampedCaret = Math.max(0, Math.min(caret, text.length));
  const prefix = text.slice(0, clampedCaret);

  // Find the last whitespace/newline boundary before caret
  let tokenStart = clampedCaret;
  while (tokenStart > 0 && !/\s/.test(prefix[tokenStart - 1]!)) {
    tokenStart -= 1;
  }

  if (tokenStart >= clampedCaret) {
    return null;
  }

  const rawCh = prefix[tokenStart];
  const ch = rawCh === '＠' ? '@' : rawCh === '￥' ? '$' : rawCh === '／' ? '/' : rawCh;
  const query = prefix.slice(tokenStart + 1, clampedCaret);

  if (ch === '@' || ch === '$') {
    // Disallow backticks inside trigger token (e.g. inline code)
    if (query.includes('`')) return null;
    // Preceding character is guaranteed absent or whitespace by loop above
    return {
      trigger: ch,
      query,
      start: tokenStart,
      end: clampedCaret,
    };
  }

  if (ch === '/') {
    // `/` is only valid at start of text or immediately after a newline (and not part of Unix path like /etc/hosts mid-line)
    if (tokenStart === 0 || prefix[tokenStart - 1] === '\n') {
      return {
        trigger: '/',
        query,
        start: tokenStart,
        end: clampedCaret,
      };
    }
  }

  return null;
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
 * Detect Codex Desktop-style leading `!` single-line host shell command mode
 * (e.g. `!git status`, `!pnpm test`), ignoring Markdown image syntax `![alt](...)`
 * and multi-line prose blocks that happen to begin with `!`.
 */
export function parseLeadingShellCommand(text: string): { isShellMode: boolean; command: string } {
  if (!text.startsWith('!') || text.startsWith('![')) {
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
