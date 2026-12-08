import type { TaskDetailResponse } from '../../../lib/api';

export type TaskEventItem = TaskDetailResponse['events'][number];

/**
 * Sorts task events chronologically by `createdAt`, breaking ties by `seq`
 * and preserving original index stability. Prevents negative virtual user-message
 * seqs (`-Date.now()*1000`) from sorting ahead of positive host seqs.
 */
export function sortEventsChronologically<T extends { createdAt: string; seq: number }>(
  events: ReadonlyArray<T>,
): T[] {
  return events
    .map((ev, index) => {
      const ts = Date.parse(ev.createdAt);
      return {
        ev,
        index,
        ts: Number.isFinite(ts) ? ts : 0,
      };
    })
    .sort((a, b) => {
      if (a.ts !== b.ts) return a.ts - b.ts;
      if (a.ev.seq !== b.ev.seq) return a.ev.seq - b.ev.seq;
      return a.index - b.index;
    })
    .map((x) => x.ev);
}

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|go|py|ps1|sh|bash|zsh|yml|yaml|toml|css|scss|html|sql|rs|java|kt|swift|c|cpp|h|hpp|env|lock|txt|log|xml|vue|svelte|png|jpg|jpeg|gif|webp|svg|dockerfile)$/i;

const KNOWN_FILENAMES = new Set([
  'readme',
  'readme.md',
  'agents.md',
  'claude.md',
  'dockerfile',
  'makefile',
  'package.json',
  'go.mod',
  'cargo.toml',
  'pyproject.toml',
  'tsconfig.json',
]);

export interface ParsedFileLineRef {
  path: string;
  line?: number;
}

/**
 * Parses relative file references with optional `:line`, `:line:col`, or `#Lline(-Lend)` suffixes.
 */
export function parseFileLineRef(raw: string): ParsedFileLineRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 220 || /\s/.test(trimmed)) return null;
  if (/^https?:\/\//i.test(trimmed)) return null;

  let pathPart = trimmed;
  let line: number | undefined;

  const hashMatch = pathPart.match(/#L(\d+)(?:-L?\d+)?$/i);
  if (hashMatch) {
    const parsedLine = Number(hashMatch[1]);
    if (Number.isFinite(parsedLine) && parsedLine > 0) line = parsedLine;
    pathPart = pathPart.slice(0, hashMatch.index);
  } else {
    const colonMatch = pathPart.match(/:(\d+)(?::\d+)?$/);
    if (colonMatch) {
      const parsedLine = Number(colonMatch[1]);
      if (Number.isFinite(parsedLine) && parsedLine > 0) line = parsedLine;
      pathPart = pathPart.slice(0, colonMatch.index);
    }
  }

  const cleaned = pathPart.replace(/^\.[\\/]/, '').replace(/\\/g, '/');
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z]:/.test(cleaned) || cleaned.startsWith('-')) {
    return null;
  }

  const lower = cleaned.toLowerCase();
  const baseName = lower.slice(lower.lastIndexOf('/') + 1);
  if (KNOWN_FILENAMES.has(lower) || KNOWN_FILENAMES.has(baseName) || FILE_EXT_RE.test(lower)) {
    return line !== undefined ? { path: cleaned, line } : { path: cleaned };
  }
  return null;
}
