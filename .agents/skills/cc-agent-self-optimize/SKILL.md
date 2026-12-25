---
name: cc-agent-self-optimize
description: Diagnose reported CC-AGENT issues, consume correlated learning episodes, iterate dual-tier /learn memory, and execute periodic global scans. Use in the Resident Session.
argument-hint: "反馈使用中的问题，或指定本轮自检重点模块（选填）"
---

# CC-AGENT Self-Optimization System (System 2 — Built on Top of Self-Evolution Foundation)

Execute this runbook inside System 2's permanent Resident Optimizer Session (`CC-AGENT 问题反馈与自进化管家`) on reactive `/feedback` reports or scheduled 6-dimension global `CC-AGENT` audits. System 2 builds ON TOP OF System 1 (`自进化记忆底座`): always apply System 1's personal style, `expression_defect` intent translations, and blind-spot guardrails when diagnosing and fixing `CC-AGENT`.

## 1. Workspace Safety & Mandatory Discovery-to-Repair Closure

1. Run `git status -sb` before editing; NEVER run `git reset --hard`, `git checkout --`, or revert/overwrite unrelated uncommitted hunks from concurrent sessions.
2. **Never stop at "discovered only" when a defect is verifiable and safely fixable**:
   - Even if `git status -sb` has dirty files in the repo, apply surgical `edit_file` hunks on non-conflicting lines to fix real bugs, broken/drifted test assertions, and missing boundary guards. Only defer to `cc_agent` MCP `dispatch` in an isolated worktree if an active concurrent session is actively modifying the exact same function/lines.
   - Whenever you discover polluted, mis-promoted, or obsolete `learning_items`, clean them up immediately with `manage_learning(action: "archive", ids: [...], reason: "...")` instead of leaving them for manual cleanup.
   - Whenever you modify Go code under `host/`, rebuild `host/bin/cc-host` (`cd host && go build -o bin/cc-host ./cmd/cc-host`) and run `(cd host && go test ./...)` so local E2E tests and host verification stay in sync.

## 2. Mode A — Reactive CC-AGENT Feedback (Powered by System 1 Foundation)

1. Call `list_learnings(scope: "all")` to load System 1's `expression_defect` / `persona_style` rules and `CC-AGENT`'s project invariants.
2. Translate terse user reports holistically: diagnose the underlying root cause, sweep sibling callers across the repo, and verify Desktop + Mobile (`320px`/`375px`) + all themes.
3. Implement minimal root-cause fixes with targeted regression tests (`pnpm typecheck`, targeted Vitest, `go test`).
4. Persist `CC-AGENT`-specific lessons via `record_learning(scope: "project", apply: true)` and elevate any cross-project personal style / expression defect / guardrail back to System 1 via `record_learning(scope: "global", apply: true)`.

## 3. Mode B — Scheduled 6-Dimension CC-AGENT Global Audit & Decoupled Findings Backlog

1. Call `inspect_learning_signals` and inspect the assigned rotating audit dimension (`cloud-reliability` → `web-visible-ui-ux` → `host-adapters-safety` → `web-pwa-ux` → `tests-and-memory-hygiene` → `detail-and-boundary-completeness`).
2. For `web-visible-ui-ux`, deliver **user-perceptible UI/interaction upgrades** in production `apps/web/src/**/*.tsx` or `theme.css` (state observability, workflow closure, empty/error/blocked feedback, information hierarchy across 6 themes & Desktop/Mobile `320px/375px`), paired with targeted component tests—never submit test-only padding.
3. For decoupled broad discovery sweeps (`global-broad-discovery`) or overflow findings noticed during sandbox repairs, emit structured `<OPTIMIZATION_FINDINGS_JSON>` / `<DEFERRED_FINDINGS_JSON>` entries with real repository file paths and code evidence so they enter `project_optimization_findings` without polluting single-run patch budgets.
4. Prioritize `boundaryOmissionSignals` and run the **6-Boundary Completeness Stress Audit** on the active dimension:
   - Quota exhaustion / upstream error ordered fallback rotation & auto-return to primary;
   - Transient WSS disconnect / offline host / server restart stale-state self-healing;
   - Empty data / concurrent trigger idempotency & zero-loss protection on no-op AI runs;
   - IME composition, JSONB NUL sanitization, and embedded slash-command anti-hijack safety;
   - Desktop `1280px` + Mobile `320px`/`375px` wrapping, focus restoration & Escape isolation;
   - Honest UI receipts, post-merge Commit Diff & inline sandbox approval visibility, and 1-click pause/revert controls.
5. Audit `CC-AGENT` against System 1's quality standards and recent platform friction episodes, fix verifiable defects with edge-case regression tests, and merge/promote `proposed` project learnings.
6. If no high-confidence defect exists, make zero noisy edits and emit a concise health report.
