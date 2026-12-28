# CC-AGENT Continuous Learning & Self-Optimization Governance

This document holds the detailed governance specification moved out of root `AGENTS.md` so the repository map stays concise (one screen, `<= 80` lines / `<= 3.2 KB`).

## 1. AGENTS.md Write Safety & Cross-Harness Sync

- `AGENTS.md` is the Single Source of Truth for repository-wide engineering rules.
- `record_learning(apply: true, targetPath: "AGENTS.md")` must never replace the curated file with a fragment:
  - `syncLearningToHost` treats only content starting with `<coding_guidelines>`, `<!--`, `---`, or `# ` as a full document.
  - Fragments are merged idempotently via `mergeLearningFragmentIntoAgentsMd` (`apps/cloud/src/learning/agentsMdMerge.ts`).
  - If the current `AGENTS.md` cannot be read for any reason other than file-not-found, the write aborts safely rather than overwriting.
- `SyncAgentsMd` (`host/internal/gitops/context.go`) writes:
  - `CLAUDE.md`: full synced copy (Claude Code reads `CLAUDE.md` directly and ignores `AGENTS.md`).
  - `GEMINI.md`: compact 3-line pointer to `AGENTS.md` (prevents Antigravity from loading duplicate rules twice while avoiding Git symlinks for Windows compatibility).

## 2. L5 Propose-Only Safety Gate & Memory Governance

- **Propose-Only for Unattended L5**: Autonomous background L5 sessions (`learning_distiller`, `project_optimizer*`, `project_discovery_scanner`, `self_evolution_foundation`, and cross-project auto-promotion `system:cross-project-promotion`) are hard-downgraded in code (`apps/cloud/src/mcp/server.ts`, `apps/cloud/src/learning/service.ts`, `isAutonomousL5SessionContext`) to `status: 'proposed'` and cannot self-apply rules to active harnesses or `~/.agents/rules/`. Human approval via Web UI (`POST /api/learnings/:id/apply`) or explicit interactive `/learn` sessions remain able to apply.
- **Versioned Revisions & Anti-Fragmentation**: Every `record_learning` mutation writes a versioned snapshot (`learning_revisions`) with 1-click rollback, applies semantic overlap merging (`SkillFlow`), enforces Turn-1 core slot budgets (`4 / 5 / 5`, overflow auto-demoted to `domain_triggered`), and tracks `session_learning_attributions` + `harness_routing_priors`.
- **Cross-Project Isomorphic Promotion**: Rules verified across `>= 2` distinct canonical repositories (`canonicalProjectRepoKey`, collapsing multi-host copies of the same repo) promote into global `proposed` memory for human review; promoted skills emit valid single-line YAML frontmatter.
- **Executable Declarative Checks**: `applied` `learning_items` carrying `declarativeCheckJson` (`forbidden_regex` / `co_change` / `required_pattern`) are executed deterministically in Gate 2 via `evaluateDeclarativeLearningChecks` (`apps/cloud/src/learning/gateInvariants.ts`) with ReDoS safety guards.

## 3. 3-Level Feature Tree & 6-Role Multi-Agent Pipeline

- **3-Level Vertical Feature Tree (`project_feature_nodes`)**: Built-in 6-domain × 19-module × 48-atomic-slice tree for `CC-AGENT` (plus auto-synthesis + Stage-2 `<MICRO_SPEC_BATCH_JSON>` refinement for third-party repos). Every L2 module anchors an aligned batch of 7-state `Zero-Stub` Micro-Spec Cards (`S-x.y.z`) mapped 1-to-1 to L3 slices.
- **Scheduling & Stall Exits**: Prioritizes unscanned L3 cold zones, live error/correction signals, and open findings; enforces 24h `healthy_cooldown`, `consecFailCount` failure backoff (30m first fail, 18h `>= 2` fails), pending `review_ready` module/domain load-balancing (`-65` same module, `-20` same domain), and `consec_patch_count >= 3` `consolidate_arch` escalation.
  - **6-Role Separation-of-Concerns Pipeline (`multiAgentPipeline.ts` / `projectOptimizer.ts`)**:
  - `① scanner` (including JTBD Core-Loop Usability Audit `gapKind: "core_loop_incomplete"`) → `② architect` (dual-track: `K=1` atomic fix `<= 3` prod files, OR `epicSlices` `K=2..4` ordered vertical sub-feature slices each `<= 3` prod files + `coreLoopChecklist`) → sequential `Slice 1..K (③ implementer ⇄ ④ reviewer ⇄ ⑤ tester)` → `⑥ evolver` in fresh isolated contexts over one shared `git worktree` under `auto_in_worktree`, converging multi-slice epics into **one unified Complete Feature Acceptance Card (`完整功能验收卡`)**.
  - **Deterministic Edge Contracts**: Read-only roles (`scanner`, `architect`, `reviewer`, `evolver`) are verified by SHA-256 diff immutability; `⑤ tester` is verified by production file hash immutability; `④ reviewer` enforces `coreLoopCompleteOk` to reject overview-only shells missing basic CRUD/drill-down/runtime-consumption actions; multi-slice runs isolate per-slice whitelist and diff deltas via `epicSliceBaseHashes` and preserve verified prior slices in `review_ready` (`epicPartialHold`) on non-sensitive mid-chain blocks.
  - **4 Combined Metrics Gates (`gateInvariants.ts` + `projectOptimizer.ts`)**:
    1. Gate 1: Sensitive file path block (`.env*`, `*.key`, `secrets.*`).
    2. Gate 2: Co-change pairs, `CC_AGENT_DEFAULT_FORBIDDEN_PATTERNS`, secret redaction scan, visible-UI production guard (exempting `backend_state`/`host_runtime`), `protect-tests` tamper guard (blocks deleting existing test files, adding `.skip`/`.only`/`t.Skip`, or net assertion removal), and `applied` `declarativeCheckJson` rules.
    3. Gate 3: Production-scoped patch budget (never penalizes additive unit tests).
    4. Gate 4: Executable `git.worktree.verify` with structured diagnostic failure extraction (`extractDiagnosticFailureExcerpt`, 1100 chars) and module-targeted Tier-1 test suites (`WEB_MODULE_DEFAULT_TEST_SUITES` / `CLOUD_MODULE_DEFAULT_TEST_SUITES`).
  - Visible UI upgrades (`ui_ux`), architectural consolidations (`arch_consolidation`), and diverged baselines route to `review_card` human confirmation cards with 6-role receipts + 3-tier Unified Diff (worktree → `diffSnapshot` → Host `git log` commit fallback).

## 4. Feature Detail, 6-Boundary Gate & Offline Harness Eval

- Single happy-path feature requests implicitly require 6-boundary lifecycle coverage: (1) input/empty/extreme/IME/stale-data edge cases, (2) quota-exhaustion/timeout/network-jitter/disconnect fallback & recovery chains, (3) cross-page/cross-session/concurrent-write consistency, (4) reload/restart/migration/rollback idempotency, (5) dual-viewport (`Desktop + 320px/375px` mobile) & 6-theme integrity, and (6) secret/scope/destructive-action safety.
- Run `pnpm lint:invariants` (`scripts/check-invariants.mjs`) and `pnpm eval:harness:check` (`scripts/harness-eval/`) to validate static invariants and offline regression benchmarks before expanding harness rules or pipelines.
