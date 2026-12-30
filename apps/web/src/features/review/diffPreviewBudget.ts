import type { GitDiffFile } from '@cc-agent/protocol';
import type { CSSProperties } from 'react';

const MAX_DIFF_PREVIEW_CHARACTERS = 3600;

export const clippedDiffRowStyle: CSSProperties = { minWidth: 0 };
export const clippedDiffCodeStyle: CSSProperties = { minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' };

export function getDiffPreview(
  lines: GitDiffFile['lines'],
  maxLines: number,
  { expanded = false, split = false } = {},
) {
  const visible: GitDiffFile['lines'] = [];
  let clippedLine: GitDiffFile['lines'][number] | null = null;
  if (expanded) return { lines, clippedLine, hiddenLineCount: 0 };

  let remaining = MAX_DIFF_PREVIEW_CHARACTERS;
  for (const line of lines.slice(0, maxLines)) {
    // Context and hunk lines are rendered in both columns of the split view.
    const copies = split && line.kind !== 'add' && line.kind !== 'del' ? 2 : 1;
    const cost = line.text.length * copies;
    if (cost <= remaining) {
      visible.push(line);
      remaining -= cost;
      continue;
    }
    let end = Math.floor(remaining / copies);
    if (end === 0) break;
    const lastCodeUnit = line.text.charCodeAt(end - 1);
    if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end -= 1;
    clippedLine = { ...line, text: line.text.slice(0, end) };
    visible.push(clippedLine);
    break;
  }
  return { lines: visible, clippedLine, hiddenLineCount: lines.length - visible.length };
}
