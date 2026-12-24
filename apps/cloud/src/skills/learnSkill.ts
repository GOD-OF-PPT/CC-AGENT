/**
 * Internalized cross-harness `/learn` skill for CC-AGENT.
 *
 * When a user invokes `/learn [focus]`, `$learn [focus]`, or attaches the `learn` skill chip
 * in Web/Mobile Composer across any of the 5 CLI harnesses (Codex, Claude Code, Antigravity,
 * Factory Droid, DSH), CC-AGENT expands these structured institutional-learning instructions
 * on the wire while keeping the user's timeline bubble concise (`/learn ...`).
 */

export const AUTHORITATIVE_LEARN_SKILL_SOURCE = 'cc-agent/internalized-learn';
export const AUTHORITATIVE_LEARN_ARGUMENT_HINT =
  '想沉淀哪条纠正经验、规范或排障流程？（选填，留空自动提炼本会话经验）';

export interface LearnChipLike {
  kind?: string;
  label?: string;
  value?: string;
  snippet?: string;
}

export interface LearnSkillInvocation {
  invoked: boolean;
  focusArgs: string;
  displayPrompt: string;
}

const LEADING_LEARN_RE = /^\s*(?:\/|\$)learn(?:\s+([\s\S]*))?$/i;
const TOKEN_LEARN_RE = /(?:^|\s)(?:\/|\$)learn(?=\s|$)/i;

function isLearnSkillChip(chip: LearnChipLike): boolean {
  if (!chip || chip.kind !== 'skill') return false;
  const raw = (chip.value || chip.label || '').trim().replace(/^[/\$]+/, '').toLowerCase();
  return raw === 'learn';
}

/**
 * Detects an explicit user invocation of the internalized `/learn` skill via either:
 * 1. A `kind: 'skill'` chip for `learn`, or
 * 2. A leading `/learn` or `$learn` command token (with optional focus arguments).
 */
export function extractLearnSkillInvocation(
  prompt: string,
  chips?: ReadonlyArray<LearnChipLike> | null,
): LearnSkillInvocation {
  const rawPrompt = (prompt ?? '').trim();
  // Avoid double-expanding an already expanded learn prompt
  if (rawPrompt.startsWith(`[SKILL:learn · ${AUTHORITATIVE_LEARN_SKILL_SOURCE}]`)) {
    return { invoked: false, focusArgs: '', displayPrompt: rawPrompt };
  }

  const hasLearnChip = Array.isArray(chips) && chips.some(isLearnSkillChip);
  const leadingMatch = rawPrompt.match(LEADING_LEARN_RE);

  if (!hasLearnChip && !leadingMatch) {
    return { invoked: false, focusArgs: '', displayPrompt: rawPrompt };
  }

  let focusArgs = '';
  if (leadingMatch) {
    focusArgs = (leadingMatch[1] ?? '').trim();
  } else if (hasLearnChip) {
    focusArgs = rawPrompt.replace(TOKEN_LEARN_RE, ' ').trim();
  }

  // Strip default placeholder text inserted by composer when chip was sent with empty textarea
  if (focusArgs === '请结合以上引用上下文处理' || focusArgs === '请查看附件图片/文件') {
    focusArgs = '';
  }

  const displayPrompt = focusArgs ? `/learn ${focusArgs}` : '/learn';
  return {
    invoked: true,
    focusArgs,
    displayPrompt,
  };
}

const IMMEDIATE_APPLY_RE = /(?:直接写入|直接沉淀|直接应用|自动写入|立即生效|apply\s+directly|persist\s+immediately)/i;

/**
 * Expands the internalized `/learn` workflow into a cross-harness execution prompt compatible
 * with Codex, Claude Code, Antigravity, Factory Droid, and DSH, integrated with CC-AGENT MCP
 * learning tools (`list_learnings`, `inspect_learning_signals`, `record_learning`).
 */
export function buildAuthoritativeLearnSkillPrompt(opts: {
  focusArgs?: string;
  taskId?: string;
  projectId?: string;
  isResidentEvolution?: boolean;
  now?: Date;
}): string {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const focus = opts.focusArgs?.trim() ?? '';
  const autonomousApply = Boolean(opts.isResidentEvolution) || IMMEDIATE_APPLY_RE.test(focus);

  const lines: string[] = [
    `[SKILL:learn · ${AUTHORITATIVE_LEARN_SKILL_SOURCE}]`,
    '',
    'Distill reusable institutional knowledge from recent interactions, user corrections, bug fixes, or successes so future sessions across all 5 CC-AGENT harnesses (Codex, Claude Code, Antigravity, Factory Droid, DSH) benefit automatically.',
    '',
    '## 1. Clean, Correlate & Identify What to Learn',
    '1. Analyze recent user messages, mid-turn steers, checkpoint rewinds, and session history for explicit corrections, taste standards, constraints, overrides ("no", "instead", "不对", "不要", "还是有问题"), failed attempts vs. pivotal fixes, and recurring architectural, UX, or human blind-spot pitfalls.',
    '2. Strip noise/system wakeups and redact any secrets; isolate the **root cause** and causal arc (`Problem -> Attempt -> User Correction -> Fix`).',
    '3. If the interaction revealed no new reusable behavioral rule or workflow, explain this clearly and exit without creating noisy edits.',
    '',
    '## 2. Check Existing Dual-Tier Memory First (Prefer Update & Condense)',
    '- Call `cc_agent` MCP `list_learnings(scope: "all")`, `consume_learning_episodes(action: "list")` (and `inspect_learning_signals` when broader project telemetry is helpful) plus inspect `AGENTS.md`, `.agents/rules/*.md`, and `.agents/skills/*/SKILL.md`.',
    '- Prefer refining or consolidating an existing Rule/Skill over appending duplicate items. If `AGENTS.md` approaches ~180 lines or a `SKILL.md` exceeds ~100 lines, condense prose or split details into `.agents/rules/<topic>.md` or `.agents/skills/<slug>/REFERENCE.md`.',
    '',
    '## 3. Classify Scope & Category (System 1 Self-Evolution Foundation vs. Project Memory)',
    '- **System 1 — Self-Evolution Foundation (`scope: "global"`)** — project-agnostic personal assistant foundation inherited automatically by every project:',
    '  - `category: "persona_style"` (`kind: "rule"`, `.agents/rules/<slug>.md`): developer taste, workflow standards, aesthetic and resource discipline.',
    '  - `category: "expression_defect"` (`kind: "rule"`, `.agents/rules/<slug>.md`): human expression shorthand, omitted assumptions, or local-symptom critiques translated into full intended engineering contracts.',
    '  - `category: "defect_guardrail"` (`kind: "rule"`, `.agents/rules/<slug>.md`): proactive blind-spot counter-weights (e.g., missing boundary check, additive redesign safety, secret hygiene).',
    '  - `category: "portable_skill"` (`kind: "skill"`, `.agents/skills/<slug>/SKILL.md`): cross-project playbooks synced to host `~/.agents/skills/<slug>/SKILL.md`.',
    '- **Project Memory (`scope: "project"`)** — repository-specific invariants (e.g., consumed by System 2 CC-AGENT Self-Optimization):',
    '  - `category: "project_rule"` (`kind: "rule"`): `AGENTS.md` (auto-syncs `CLAUDE.md` + `GEMINI.md`) or `.agents/rules/<slug>.md`.',
    '  - `category: "project_skill"` (`kind: "skill"`): `.agents/skills/<slug>/SKILL.md` with single-line YAML frontmatter (`name`, third-person `description` <= 170 chars with `"Use when..."`, optional `argument-hint`).',
    '',
    '## 4. Persistence & Episode Closure',
  ];

  if (autonomousApply) {
    lines.push(
      '- Autonomous/authorized persistence mode is active (Resident Self-Evolution Session or explicit immediate-apply instruction):',
      '  1. Write or update the target Rule/Skill file in the repository cleanly.',
      '  2. Call `cc_agent` MCP `record_learning` with `apply: true` (including `kind`, `slug`, `title`, `targetPath`, `problemSummary`, `rootCause`, `fixSummary`, and `contentMarkdown`) so CC-AGENT synchronizes `CLAUDE.md` & `GEMINI.md`, refreshes the host skills catalog, and records the applied learning in Postgres.',
      '  3. Reply concisely with the classification, target path, root cause, and summary of the persisted learning.',
    );
  } else {
    lines.push(
      '- Interactive proposal mode (do NOT overwrite repository rule/skill files before user confirmation):',
      '  1. Call `cc_agent` MCP `record_learning` with `apply: false` to save the structured Learning Proposal in CC-AGENT (users can also apply it in 1 click from the Evolution Memory tab).',
      '  2. Present the classification (`Rule` vs. `Skill`), target path, root cause & rationale, and exact proposed addition/diff clearly to the user and ask for confirmation to apply.',
    );
  }

  lines.push('', 'Additional runtime context:', `- Current UTC timestamp: \`${nowIso}\``);
  if (opts.taskId) {
    lines.push(`- Task ID: \`${opts.taskId}\``);
  }
  if (opts.projectId) {
    lines.push(`- Project ID: \`${opts.projectId}\``);
  }
  if (opts.isResidentEvolution) {
    lines.push('- Session Role: `CC-AGENT Resident Feedback & Self-Optimization Session`');
  }
  if (focus) {
    lines.push('', 'User focus / lesson hint:', focus);
  }

  return lines.join('\n');
}
