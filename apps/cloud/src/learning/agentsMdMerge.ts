/**
 * Protects the shared repository `AGENTS.md` (Single Source of Truth, auto-synced to
 * `CLAUDE.md` / `GEMINI.md`) from being replaced by a single rule fragment.
 *
 * `record_learning` callers routinely pass one or two bullets as `contentMarkdown`. Writing
 * that verbatim through `git.learning.write` would overwrite every pre-existing invariant, so
 * fragments are merged into the existing document instead and only full documents overwrite.
 */

export const LEARNED_INVARIANTS_HEADING = '## Learned Invariants (appended by record_learning)';

const CLOSING_GUIDELINES_TAG = '</coding_guidelines>';

/** A full document starts with an opening wrapper tag, YAML frontmatter, a bootstrap marker, or an H1. */
export function isFullAgentsMdDocument(content: string): boolean {
  const trimmed = (content ?? '').trim();
  if (!trimmed) return false;
  return (
    /^<coding_guidelines>/i.test(trimmed) ||
    /^<!--/.test(trimmed) ||
    /^---\r?\n/.test(trimmed) ||
    /^#\s/.test(trimmed)
  );
}

export interface AgentsMdMergeResult {
  content: string;
  changed: boolean;
  mode: 'fragment_appended' | 'already_present' | 'fragment_as_new_file';
}

function normalizeForContains(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Merges a rule fragment into an existing `AGENTS.md` body. The fragment is inserted inside the
 * `<coding_guidelines>` wrapper when present (otherwise appended), under a dedicated heading so
 * curated numbered sections are never reflowed. Idempotent: a fragment already present leaves the
 * document untouched.
 */
export function mergeLearningFragmentIntoAgentsMd(
  existing: string,
  fragment: string,
): AgentsMdMergeResult {
  const existingText = existing ?? '';
  const fragmentText = (fragment ?? '').trim();

  if (!existingText.trim()) {
    return { content: fragmentText ? `${fragmentText}\n` : existingText, changed: Boolean(fragmentText), mode: 'fragment_as_new_file' };
  }
  if (!fragmentText) {
    return { content: existingText, changed: false, mode: 'already_present' };
  }
  if (normalizeForContains(existingText).includes(normalizeForContains(fragmentText))) {
    return { content: existingText, changed: false, mode: 'already_present' };
  }

  const hasHeading = existingText.includes(LEARNED_INVARIANTS_HEADING);
  const block = hasHeading ? `${fragmentText}\n` : `${LEARNED_INVARIANTS_HEADING}\n\n${fragmentText}\n`;

  const closingIdx = existingText.lastIndexOf(CLOSING_GUIDELINES_TAG);
  if (closingIdx >= 0) {
    const head = existingText.slice(0, closingIdx).replace(/\s+$/, '');
    const tail = existingText.slice(closingIdx);
    return { content: `${head}\n\n${block}${tail}`, changed: true, mode: 'fragment_appended' };
  }

  const head = existingText.replace(/\s+$/, '');
  return { content: `${head}\n\n${block}`, changed: true, mode: 'fragment_appended' };
}

/** Host `ReadFile` surfaces a missing file as an `os.Stat` error; everything else must abort the write. */
export function isFileNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /no such file or directory|cannot find the (?:file|path)|file does not exist|ENOENT/i.test(msg);
}
