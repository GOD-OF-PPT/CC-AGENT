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

## 3. Mode B — 3-Level Feature Tree, Batched Micro-Specs & 6-Role Separation-of-Concerns Pipeline

1. Use the **3-Level Full-Stack Feature Tree & Milestone-Batched Micro-Spec Deck** (`project_feature_nodes`: 6 L1 domains × 19 L2 modules × 48 L3 atomic slices for `CC-AGENT`, strictly capped at 3 levels, with auto-synthesized 3-level slices + baseline 7-state `Zero-Stub` Micro-Spec Cards for third-party projects) as the primary scan entrypoint—prioritizing unscanned L3 cold zones and live error/correction signals while keeping healthy slices in 24h cooldown, rolling up progress to L2/L1, and escalating `consec_patch_count >= 3` hotspots into architectural consolidation (`consolidate_arch`).
2. Respect the **6-Role Separation-of-Concerns Contract** on one shared isolated `git worktree` (pre-synced safely via `WorktreeCreateCommand.syncRemote` without touching dirty main trees, injecting both the active L3 Micro-Spec Card and sibling L2 batch invariants into every role):
   - **`① Scanner` (isolated worktree + Cloud zero-write guard)**: Audit the L3 vertical feature slice (`Web → Cloud → Host`) against its 7-state matrix, `FD` thresholds, `Zero-Stub` controls, and sibling boundaries. If healthy, emit `<SCAN_REPORT_JSON>` with `"verdict": "HEALTHY_NOOP"` for instant cooldown exit—never invent synthetic micro-race patches.
   - **`② Architect` (isolated worktree + Cloud zero-write guard)**: Emit `<PLAN_SPEC_JSON>` with `changeKind` (`ui_ux | arch_consolidation | bug_boundary | test_gap`), `microSpecCardId`, a single highest-impact root-cause slice (`<= 250` prod net lines, deferring secondary independent findings to `nonGoals`), `allowedFiles` whitelist (1–4 files), `nonGoals`, `antiBandAidCheck`, `sevenStateContract`, `zeroStubAudit`, and `siblingGuardCheck` (plus optional `<MICRO_SPEC_BATCH_JSON>` to sharpen synthesized cards for third-party repos).
   - **`③ Implementer` (`auto_in_worktree`)**: Implement strictly within `allowedFiles` (+ companion tests / CSS / co-change pairs), uphold the active Micro-Spec Card and sibling batch guardrails, emit `<IMPLEMENT_REPORT_JSON>` immediately once Tier-1 tests & static checks pass (no redundant line-counting loops), and handle `④`/`⑤` rework loops (max `2` rounds); `reconcileStaleRuns` enforces activity-aware stage timeouts (`35m` idle / `60m` active-heartbeat cap per stage, `120m–160m` total).
   - **`④ Reviewer` (isolated worktree + Cloud SHA-256 zero-write guard, blind context)**: Audit `<PLAN_SPEC_JSON>` + active Micro-Spec Card & sibling invariants + live `git diff` + `AGENTS.md` invariants; emit `<REVIEW_VERDICT_JSON>` (`PASS` or `REWORK`).
   - **`⑤ Tester` (`auto_in_worktree`, tests only + Cloud prod-hash guard)**: Run/strengthen fast Tier-1 (`<10s`) module-targeted unit & Fake-Timer component tests (never slow per-slice Playwright/browser E2E) + Cloud 4-Gate verifier; emit `<TEST_VERDICT_JSON>`.
   - **`⑥ Evolver` (tool-free single turn)**: Emit `<EVOLVER_FEEDBACK_JSON>` to update L3 slice health/cooldown & verified Micro-Spec receipt, distill rework guardrails into `learning_items`, damp same-file deferred findings, and route `ui_ux`/`arch_consolidation`/diverged runs to `review_card` while auto-merging verified low-risk fixes.
3. For `ui_ux` / `web-visible-ui-ux`, deliver **user-perceptible UI/interaction upgrades** in production `apps/web/src/**/*.tsx` or `theme.css` (state observability, workflow closure, empty/error/blocked feedback, information hierarchy across 6 themes & Desktop/Mobile `320px/375px`), paired with targeted component tests—never submit test-only padding.
4. For decoupled broad discovery sweeps (`global-broad-discovery`) or overflow findings noticed during sandbox repairs, emit structured `<OPTIMIZATION_FINDINGS_JSON>` / `<DEFERRED_FINDINGS_JSON>` entries with real repository file paths and code evidence so they enter `project_optimization_findings` without polluting single-run patch budgets.
5. Prioritize `boundaryOmissionSignals` and run the **6-Boundary Completeness Stress Audit** on the active feature node:
   - Quota exhaustion / upstream error ordered fallback rotation & auto-return to primary;
   - Transient WSS disconnect / offline host / server restart stale-state self-healing;
   - Empty data / concurrent trigger idempotency & zero-loss protection on no-op AI runs;
   - IME composition, JSONB NUL sanitization, and embedded slash-command anti-hijack safety;
   - Desktop `1280px` + Mobile `320px`/`375px` wrapping, focus restoration & Escape isolation;
   - Honest UI receipts, 6-role verdict summaries, post-merge Commit Diff & inline sandbox approval visibility, and 1-click pause/revert controls.
6. If no high-confidence defect exists, make zero noisy edits and emit `HEALTHY_NOOP`.
