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

/**
 * A fragment may start with a comment marker, divider, single H1, or an opening wrapper tag,
 * so none of those prefixes alone proves the payload is a complete document. Require either a
 * closed wrapper, complete YAML frontmatter with a key-value pair, or document-scale headings
 * (H1 plus a section heading) before allowing a whole-file overwrite.
 */
export function isFullAgentsMdDocument(content: string): boolean {
  const normalized = (content ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;

  const hasOpeningWrapper = /<coding_guidelines(?:\s[^>]*)?>/i.test(normalized);
  const hasClosingWrapper = /<\/coding_guidelines>/i.test(normalized);
  if (hasOpeningWrapper && hasClosingWrapper) return true;

  const frontmatter = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (frontmatter && /(?:^|\n)[A-Za-z0-9_-]+:\s*\S/.test(frontmatter[1] ?? '')) {
    return true;
  }

  const headings = normalized.match(/^#{1,6}\s+\S.*$/gm) ?? [];
  const hasH1 = headings.some((line) => /^#\s+\S/.test(line));
  const hasSectionHeading = headings.some((line) => /^#{2,6}\s+\S/.test(line));
  return hasH1 && hasSectionHeading;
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
  if (/denied|permission|forbidden|timed?\s*out|EACCES|EPERM|unavailable|offline/i.test(msg)) return false;
  return /no such file or directory|cannot find the (?:file|path)|file does not exist|ENOENT/i.test(msg);
}

const STRUCTURAL_ESCAPED_MD_RE =
  /^---(?:\\r)?\\nname:\s*\S+|(?:\\r)?\\n(?:(?:\\r)?\\n|---\s*(?:(?:\\r)?\\n|$)|#{1,6}\s|[-*]\s|\d+\.\s|>\s|<\/?coding_guidelines>)/i;

/**
 * Unescapes double-escaped `\n` / `\r\n` sequences when an LLM tool call serialized a multi-line
 * Markdown rule or `SKILL.md` onto a single line with zero real line breaks.
 *
 * Preserves any document that already contains real newlines as well as literal `\n` inside
 * inline backtick code spans (e.g. ``strip `\n` before parsing``).
 */
export function unescapeSingleLineMarkdown(raw: string): string {
  if (!raw || /[\r\n]/.test(raw)) return raw;
  const outsideCode = raw.replace(/`+[^`]*`+/g, '');
  if (!STRUCTURAL_ESCAPED_MD_RE.test(outsideCode)) return raw;
  return raw
    .split(/(`+[^`]*`+)/g)
    .map((segment, idx) => (idx % 2 === 1 ? segment : segment.replace(/\\r\\n|\\n/g, '\n')))
    .join('');
}

/** True when `targetPath` points to a `.agents/skills/<slug>/SKILL.md` file. */
export function isSkillMdTargetPath(targetPath: string): boolean {
  const clean = (targetPath ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  return /^\.agents\/skills\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\/SKILL\.md$/.test(clean);
}

/** True when `content` starts with a multi-line YAML frontmatter block declaring `name:`. */
export function hasValidSkillFrontmatter(content: string): boolean {
  const normalized = unescapeSingleLineMarkdown(content ?? '').trim();
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match?.[1]) return false;
  return /^name:\s*\S+/m.test(match[1]);
}

/**
 * Detects 1–2 line pointer summaries (such as `See \`.agents/rules/...\`: ...` or
 * `Use \`.agents/skills/.../SKILL.md\` to ...`) seeded in ledger rows, which must never overwrite
 * the curated multi-section Markdown/Skill file on disk.
 */
export function isPointerStubLearningContent(targetPath: string, content: string): boolean {
  const cleanPath = (targetPath ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!cleanPath.startsWith('.agents/rules/') && !cleanPath.startsWith('.agents/skills/')) {
    return false;
  }
  const normalized = unescapeSingleLineMarkdown(content ?? '').trim();
  if (!normalized) return false;
  if (/^(?:---\r?\n|#\s|<coding_guidelines>|<!--)/.test(normalized)) return false;
  if (normalized.split(/\r?\n/).length > 2) return false;
  return /^(?:see|use|refer\s+to)\s+`?\.agents\/(?:rules|skills)\/[^\s`:]+\.md`?(?:[:\s]|$)/i.test(
    normalized,
  );
}

export interface SkillFrontmatterFallbackMeta {
  slug: string;
  title?: string | null;
  fixSummary?: string | null;
}

function inferSlugFromSkillPath(targetPath: string, fallbackSlug?: string): string {
  const clean = (targetPath ?? '').trim().replace(/\\/g, '/');
  const m = clean.match(/\.agents\/skills\/([^/]+)\/SKILL\.md$/i);
  const candidate = (fallbackSlug?.trim() || m?.[1] || 'custom-skill')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '');
  return candidate || 'custom-skill';
}

function buildSingleLineSkillDescription(meta: SkillFrontmatterFallbackMeta): string {
  const base = `${meta.title?.trim() || meta.slug} - ${meta.fixSummary?.trim() || 'Apply verified workflow steps'}`
    .replace(/[\r\n]+/g, ' ')
    .replace(/:\s+/g, ' - ')
    .replace(/["`]+/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const hasUseWhen = /\buse when\b/i.test(base);
  const suffix = hasUseWhen ? '' : '. Use when working on matching tasks.';
  const maxBase = Math.max(24, 168 - suffix.length);
  const clipped = base.length > maxBase ? `${base.slice(0, maxBase - 1).trim()}…` : base;
  return `${clipped.replace(/\.+$/, '')}${suffix}`;
}

/**
 * Ensures a `SKILL.md` body carries valid single-line YAML frontmatter (`name` + `description`).
 */
export function ensureValidSkillDocument(
  content: string,
  meta: SkillFrontmatterFallbackMeta & { targetPath?: string },
): string {
  const normalized = unescapeSingleLineMarkdown(content ?? '').trim();
  if (hasValidSkillFrontmatter(normalized)) {
    return `${normalized}\n`;
  }
  const slug = inferSlugFromSkillPath(meta.targetPath ?? '', meta.slug);
  const desc = buildSingleLineSkillDescription({ ...meta, slug });
  const heading = meta.title?.trim() || slug;
  const body = normalized
    ? /^#\s/m.test(normalized)
      ? normalized
      : `# ${heading}\n\n${normalized}`
    : `# ${heading}\n\n${meta.fixSummary?.trim() || heading}`;
  return ['---', `name: ${slug}`, `description: "${desc}"`, '---', '', body, ''].join('\n');
}

/**
 * Protects curated `.agents/skills/<slug>/SKILL.md` files from being overwritten by frontmatter-less
 * fragments or pointer stubs: full frontmatter-bearing skill documents update normally, while
 * fragments merge idempotently into the existing skill (or synthesize valid frontmatter if new).
 */
export function mergeLearningIntoSkillMd(
  existing: string,
  incoming: string,
  meta: SkillFrontmatterFallbackMeta & { targetPath?: string },
): AgentsMdMergeResult {
  const existingText = unescapeSingleLineMarkdown(existing ?? '');
  const incomingNorm = unescapeSingleLineMarkdown(incoming ?? '').trim();

  if (!incomingNorm) {
    return { content: existingText, changed: false, mode: 'already_present' };
  }
  if (
    existingText.trim() &&
    meta.targetPath &&
    isPointerStubLearningContent(meta.targetPath, incomingNorm)
  ) {
    return { content: existingText, changed: false, mode: 'already_present' };
  }
  if (hasValidSkillFrontmatter(incomingNorm)) {
    const full = `${incomingNorm}\n`;
    if (normalizeForContains(existingText) === normalizeForContains(full)) {
      return { content: existingText || full, changed: false, mode: 'already_present' };
    }
    return {
      content: full,
      changed: true,
      mode: existingText.trim() ? 'fragment_appended' : 'fragment_as_new_file',
    };
  }
  if (!existingText.trim()) {
    return {
      content: ensureValidSkillDocument(incomingNorm, meta),
      changed: true,
      mode: 'fragment_as_new_file',
    };
  }
  if (normalizeForContains(existingText).includes(normalizeForContains(incomingNorm))) {
    return { content: existingText, changed: false, mode: 'already_present' };
  }

  const baseDoc = hasValidSkillFrontmatter(existingText)
    ? existingText.replace(/\s+$/, '')
    : ensureValidSkillDocument(existingText, meta).replace(/\s+$/, '');
  const hasHeading = baseDoc.includes(LEARNED_INVARIANTS_HEADING);
  const block = hasHeading ? `${incomingNorm}\n` : `${LEARNED_INVARIANTS_HEADING}\n\n${incomingNorm}\n`;
  return {
    content: `${baseDoc}\n\n${block}`,
    changed: true,
    mode: 'fragment_appended',
  };
}
