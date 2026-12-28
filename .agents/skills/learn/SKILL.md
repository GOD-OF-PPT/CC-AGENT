---
name: learn
description: Distill reusable global personal rules/guardrails/skills and project rules/skills from cleaned, correlated dialogue arcs. Use when invoking /learn or fixing bugs.
argument-hint: "想沉淀哪条纠正经验、规范或排障流程？（选填）"
---

# Learn — Continuous Dual-Tier Institutional & Personal Memory

Persist high-signal lessons into the **Global Personal Assistant Foundation** (inherited by every new project) or **Project Foundation** across all 5 harnesses (`codex`, `claude`, `antigravity`, `droid`, `dsh`).

## 1. Clean, Correlate & Identify What to Learn

1. Strip system wakeups/noise and redact secrets; correlate recent user corrections, mid-turn steers, checkpoint rewinds, failed attempts, **and post-delivery basic-functionality follow-up arcs (`shallow_decomposition_followup`: where a 1-sentence/epic request was initially delivered as a shallow overview shell and the user had to repeatedly ask for detail drill-down, edit/cancel, runtime config wiring, or filter/batch)** into a causal arc (`Initial 1-Sentence Epic -> Shallow Overview Attempt -> Follow-up Missing Sub-Features -> Complete Resolution`).
2. Call `cc_agent` MCP `consume_learning_episodes(action: "list")` and `inspect_learning_signals` (checking `shallowDecompositionSignals` alongside `boundaryOmissionSignals`) when broader telemetry or pending correlated episodes exist.
3. When distilling a `shallow_decomposition_followup` arc, NEVER emit fragmented one-off bug rules—refine the matching Functional Archetype (`config_policy`, `async_queue_orchestration`, `review_feedback_card`, `list_drilldown_crud`, `cross_host_sync_io`) or `expr-one-sentence-epic-requires-subfeature-tree-before-code` so Turn 1's `1.A` decomposition tree includes those sub-features upfront next time.
4. If the interaction revealed no new reusable behavioral guardrail or procedure, explain briefly and exit without noisy edits.

## 2. Check Existing Dual-Tier Memory First (Prefer Update & Condense)

1. Call `cc_agent` MCP `list_learnings(scope: "all")` and inspect `AGENTS.md`, `.agents/rules/*.md`, and `.agents/skills/*/SKILL.md`.
2. Prefer refining or reinforcing an existing Rule/Skill over appending duplicates. Split details into `.agents/rules/<slug>.md` or `.agents/skills/<slug>/REFERENCE.md` if `AGENTS.md` nears 180 lines or a `SKILL.md` exceeds 100 lines.

## 3. Classify Scope & Target Format

- **System 1 — Personal Self-Evolution Foundation (`scope: "global"`)** — auto-injected into every project & synced to host `~/.agents/`:
  - `persona_style` (`kind: "rule"`, `.agents/rules/<slug>.md`): developer taste, workflow, and resource standards.
  - `expression_defect` (`kind: "rule"`, `.agents/rules/<slug>.md`): human expression shorthand/ambiguity translated into complete implicit engineering intent.
  - `defect_guardrail` (`kind: "rule"`, `.agents/rules/<slug>.md`): proactive blind-spot checks and safety counter-weights.
  - `portable_skill` (`kind: "skill"`, `.agents/skills/<slug>/SKILL.md`): reusable cross-project workflows synced to `~/.agents/skills/`.
- **Project Memory (`scope: "project"`)** — repository-specific rules & skills (e.g., CC-AGENT Self-Optimization):
  - `project_rule` (`kind: "rule"`): `AGENTS.md` (auto-syncs `CLAUDE.md` + `GEMINI.md`) or `.agents/rules/<slug>.md`. For `AGENTS.md`, pass either the complete document (starts with `<coding_guidelines>` or `# `) or a bullet fragment; fragments are merged idempotently, never overwrite.
  - `project_skill` (`kind: "skill"`): `.agents/skills/<slug>/SKILL.md` (single-line frontmatter `name`, `description` <= 170 chars with `"Use when..."`).

## 4. Persist & Close Episodes

- **Interactive ad-hoc session**: call `record_learning(apply: false)` and show diff/classification for confirmation.
- **Resident Self-Evolution Session** (or explicit immediate apply): call `record_learning(apply: true, scope, category, ...)` and mark processed episodes via `consume_learning_episodes(action: "mark")`.
