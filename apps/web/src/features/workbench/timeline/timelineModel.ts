import type { TaskDetailResponse } from '../../../lib/api';

export type TaskEventItem = TaskDetailResponse['events'][number];

/**
 * Sorts task events chronologically by `createdAt` to position synthetic negative
 * user-message turn boundaries (`seq <= 0`), then enforces strict monotonic
 * `seq ASC` ordering within each contiguous positive host-event run (`seq > 0`)
 * per session so sub-millisecond DB insert jitter never scrambles streamed deltas.
 */
export function sortEventsChronologically<
  T extends { createdAt: string; seq: number; sessionId?: string | null },
>(events: ReadonlyArray<T>): T[] {
  if (events.length === 0) return [];

  const decorated = events.map((ev, index) => {
    const ts = Date.parse(ev.createdAt);
    return {
      ev,
      index,
      ts: Number.isFinite(ts) ? ts : 0,
    };
  });

  decorated.sort((a, b) => {
    if (a.ts !== b.ts) return a.ts - b.ts;
    if (a.ev.seq !== b.ev.seq) return a.ev.seq - b.ev.seq;
    return a.index - b.index;
  });

  const out: T[] = [];
  let i = 0;
  while (i < decorated.length) {
    if (decorated[i]!.ev.seq <= 0) {
      out.push(decorated[i]!.ev);
      i++;
      continue;
    }
    let j = i;
    while (j < decorated.length && decorated[j]!.ev.seq > 0) {
      j++;
    }
    const run = decorated.slice(i, j);
    const sessionOrder = new Map<string, number>();
    for (const item of run) {
      const sk = item.ev.sessionId ?? '';
      if (!sessionOrder.has(sk)) {
        sessionOrder.set(sk, sessionOrder.size);
      }
    }
    run.sort((a, b) => {
      const sa = sessionOrder.get(a.ev.sessionId ?? '') ?? 0;
      const sb = sessionOrder.get(b.ev.sessionId ?? '') ?? 0;
      if (sa !== sb) return sa - sb;
      if (a.ev.seq !== b.ev.seq) return a.ev.seq - b.ev.seq;
      return a.index - b.index;
    });
    for (const item of run) {
      out.push(item.ev);
    }
    i = j;
  }

  return out;
}

const FILE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|go|py|ps1|sh|bash|zsh|yml|yaml|toml|css|scss|html|sql|rs|java|kt|swift|c|cpp|h|hpp|env|lock|txt|log|csv|ini|conf|cfg|out|err|xml|vue|svelte|png|jpg|jpeg|gif|webp|svg|dockerfile)$/i;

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
 * Parses relative or absolute workspace file references with optional
 * `:line`, `:line:col`, or `#Lline(Ccol)(-Lend)` suffixes.
 */
export function parseFileLineRef(raw: string): ParsedFileLineRef | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 320 || /\s/.test(trimmed)) return null;
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) &&
    !/^file:\/\//i.test(trimmed) &&
    !/^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return null;
  }

  let pathPart = trimmed;
  if (/^file:\/\//i.test(pathPart)) {
    if (/^file:\/\/localhost(?=\/|[A-Za-z]:)/i.test(pathPart)) {
      pathPart = pathPart.replace(/^file:\/\/localhost/i, '');
    } else if (/^file:\/\/(?=\/|[A-Za-z]:)/i.test(pathPart)) {
      pathPart = pathPart.replace(/^file:\/\//i, '');
    } else {
      return null;
    }
  }

  let line: number | undefined;
  const hashMatch = pathPart.match(/#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i);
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

  let cleaned = pathPart.replace(/\\/g, '/');
  if (/^\/+[A-Za-z]:\//.test(cleaned)) {
    cleaned = cleaned.replace(/^\/+/, '');
  }
  cleaned = cleaned.replace(/^\.\//, '');

  if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('//')) {
    return null;
  }

  const isWinAbs = /^[A-Za-z]:\/.+/.test(cleaned);
  const isPosixAbs = /^\/(?:[^/\s]+\/)+[^/\s]+$/.test(cleaned);
  if ((cleaned.startsWith('/') && !isPosixAbs) || (/^[A-Za-z]:/.test(cleaned) && !isWinAbs)) {
    return null;
  }

  const lower = cleaned.toLowerCase();
  const baseName = lower.slice(lower.lastIndexOf('/') + 1);
  if (KNOWN_FILENAMES.has(lower) || KNOWN_FILENAMES.has(baseName) || FILE_EXT_RE.test(lower)) {
    return line !== undefined ? { path: cleaned, line } : { path: cleaned };
  }
  return null;
}
