/**
 * Authoritative open-source `handoff` skill (`mattpocock/skills@handoff`, 1.3M+ installs on skills.sh).
 *
 * Because `mattpocock/skills@handoff` declares `disable-model-invocation: true`, CLI harnesses
 * (Claude Code `-p`, Codex app-server, Antigravity ACP, Droid, DSH) omit it from autonomous model
 * `<skills>` catalogs. When a user explicitly invokes `/handoff [focus]` or attaches the `handoff`
 * skill chip, CC-AGENT expands these authoritative instructions directly into the wire prompt while
 * keeping the user's timeline bubble concise.
 */

export const AUTHORITATIVE_HANDOFF_SKILL_SOURCE = 'mattpocock/skills@handoff';
export const AUTHORITATIVE_HANDOFF_ARGUMENT_HINT = '下一会话将聚焦什么目标？（选填）';

export const AUTHORITATIVE_HANDOFF_SKILL_BODY = [
  'Write a handoff document summarising the current conversation so a fresh agent can continue the work. Save to the temporary directory of the user\'s OS (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows) - not the current workspace.',
  '',
  'Start the document with the date and time you wrote it, and tell the next agent that every claim was true then but may have moved on: check any state (branches, PRs, issues) before acting on it.',
  '',
  'Include a "suggested skills" section in the document, naming which skills the next agent should call the Skill tool for.',
  '',
  'Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.',
  '',
  'Redact any sensitive information, such as API keys, passwords, or personally identifiable information.',
  '',
  'If the user passed arguments, treat them as a description of what the next session will focus on and tailor the doc accordingly.',
].join('\n');

export interface HandoffChipLike {
  kind?: string;
  label?: string;
  value?: string;
  snippet?: string;
}

export interface HandoffSkillInvocation {
  invoked: boolean;
  focusArgs: string;
  displayPrompt: string;
}

const LEADING_HANDOFF_RE = /^\s*(?:\/|\$)handoff(?:\s+([\s\S]*))?$/i;
const TOKEN_HANDOFF_RE = /(?:^|\s)(?:\/|\$)handoff(?=\s|$)/i;

function isHandoffSkillChip(chip: HandoffChipLike): boolean {
  if (!chip || chip.kind !== 'skill') return false;
  const raw = (chip.value || chip.label || '').trim().replace(/^[/\$]+/, '').toLowerCase();
  return raw === 'handoff';
}

/**
 * Detects an explicit user invocation of the authoritative `/handoff` skill via either:
 * 1. A `kind: 'skill'` chip for `handoff`, or
 * 2. A leading `/handoff` or `$handoff` command token (with optional focus arguments).
 */
export function extractHandoffSkillInvocation(
  prompt: string,
  chips?: ReadonlyArray<HandoffChipLike> | null,
): HandoffSkillInvocation {
  const rawPrompt = (prompt ?? '').trim();
  // Avoid double-expanding an already expanded handoff prompt
  if (rawPrompt.startsWith('[SKILL:handoff · mattpocock/skills@handoff]')) {
    return { invoked: false, focusArgs: '', displayPrompt: rawPrompt };
  }

  const hasHandoffChip = Array.isArray(chips) && chips.some(isHandoffSkillChip);
  const leadingMatch = rawPrompt.match(LEADING_HANDOFF_RE);

  if (!hasHandoffChip && !leadingMatch) {
    return { invoked: false, focusArgs: '', displayPrompt: rawPrompt };
  }

  let focusArgs = '';
  if (leadingMatch) {
    focusArgs = (leadingMatch[1] ?? '').trim();
  } else if (hasHandoffChip) {
    focusArgs = rawPrompt.replace(TOKEN_HANDOFF_RE, ' ').trim();
  }

  // Strip default placeholder text inserted by composer when chip was sent with empty textarea
  if (focusArgs === '请结合以上引用上下文处理' || focusArgs === '请查看附件图片/文件') {
    focusArgs = '';
  }

  const displayPrompt = focusArgs ? `/handoff ${focusArgs}` : '/handoff';
  return {
    invoked: true,
    focusArgs,
    displayPrompt,
  };
}

/**
 * Expands the authoritative `mattpocock/skills@handoff` instructions into an execution prompt
 * compatible with all 5 CLI harnesses (Claude, Codex, Antigravity, Droid, DSH).
 */
export function buildAuthoritativeHandoffSkillPrompt(opts: {
  focusArgs?: string;
  taskId?: string;
  ledgerPath?: string;
  handoffMirrorPath?: string;
  activeSkills?: string[];
  now?: Date;
}): string {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const focus = opts.focusArgs?.trim() ?? '';
  const mirrorPath =
    opts.handoffMirrorPath ?? (opts.ledgerPath ? '.agents/task/handoff.md' : undefined);
  const lines: string[] = [
    `[SKILL:handoff · ${AUTHORITATIVE_HANDOFF_SKILL_SOURCE}]`,
    '',
    AUTHORITATIVE_HANDOFF_SKILL_BODY,
    '',
    'Additional runtime context:',
    `- Current UTC timestamp: \`${nowIso}\``,
  ];

  if (opts.taskId) {
    lines.push(`- Task ID: \`${opts.taskId}\``);
  }
  if (opts.ledgerPath) {
    lines.push(
      `- Existing structured progress ledger: \`${opts.ledgerPath}\` (reference this path instead of duplicating its content).`,
    );
  }
  if (mirrorPath) {
    lines.push(
      `- Workspace handoff mirror path: \`${mirrorPath}\` (git-excluded). Save an identical copy of your handoff Markdown to BOTH the OS temporary directory AND \`${mirrorPath}\` so CC-AGENT can carry your exact handoff document automatically when switching harnesses.`,
    );
  }
  const cleanSkills = Array.from(
    new Set(
      (opts.activeSkills ?? [])
        .map((s) => s.trim().replace(/^[/\$]+/, ''))
        .filter((s) => Boolean(s) && s.toLowerCase() !== 'handoff'),
    ),
  );
  if (cleanSkills.length > 0) {
    lines.push(`- Active/recently used skills in this session: ${cleanSkills.map((s) => `\`${s}\``).join(', ')}`);
  }

  if (focus) {
    lines.push('', 'User arguments (what the next session will focus on):', focus);
  }

  lines.push(
    '',
    'After saving the handoff Markdown file in the OS temporary directory, reply with:',
    '1. The exact absolute path of the saved handoff file.',
    '2. A brief summary of the handoff focus and the suggested skills for the next session.',
  );

  return lines.join('\n');
}
