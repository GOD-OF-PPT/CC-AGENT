<!-- Auto-synced from AGENTS.md by CC-AGENT (Single Source of Truth, FR-CTX-03). Edit AGENTS.md instead. -->

<coding_guidelines>
# CC-AGENT Engineering Rules & Invariants

`AGENTS.md` is the Single Source of Truth for repository-wide behavioral rules. After modifying `AGENTS.md`, synchronize `CLAUDE.md` and `GEMINI.md` (via `record_learning(apply: true)` or `SyncAgentsMd`) so Codex, Claude Code, Antigravity, Factory Droid, and DSH share identical guardrails.

## 1. Architecture & Security Boundaries

- **Topology**: Thick Cloud Control Plane (`apps/cloud`, Hono + Drizzle + Postgres/PGlite) + Responsive Web/Mobile PWA (`apps/web`, React 19 + Vite) + pure Go single-binary Host Agent (`host`, `cc-host` over outbound WSS with zero Python dependency) + shared schema (`packages/protocol`, regenerate via `pnpm protocol:gen`).
- **Cloud vs Host Filesystem Boundary**: Cloud runs inside Docker on the VPS while repositories and AI CLI credentials stay strictly on Host (`FR-SEC-06`). Never use Node `fs` inside `apps/cloud` to read or write `project.repoPath`; always dispatch scoped WSS frames through `HostHub`.
- **Non-Overridable Safety**: Never issue shutdown/reboot commands (`guard.CheckCommand`), never store AI credentials or full repo snapshots in Cloud, and never force-push or destructively discard uncommitted working-tree changes from concurrent sessions.

## 2. Cloud, Database & WSS Stability

- **Postgres JSONB Sanitization**: Always sanitize inbound/outbound JSON payloads via `pgSafeJson` (`apps/cloud/src/lib/pgSafeJson.ts`) to strip NUL (`\u0000`) and lone UTF-16 surrogates before writing to Postgres JSONB. `patchPgQueryable` in `apps/cloud/src/db/index.ts` must sanitize both `cfg.values` and positional `args[1]` independently (never `else if`), because Drizzle's `node-postgres` driver passes 2-arg `client.query(queryConfigObject, params)`.
- **HostHub Async Error Isolation**: Isolate async frame/replay handlers in `HostHub` and `server.ts` so a single malformed event never crashes the process or triggers an infinite WSS replay loop; compute and persist `hosts.lastAckSeq` monotonically inside `enqueueHostDbWrite` (never regressing under concurrent `host.event` bursts) and guard `decodeURIComponent` when parsing `/ws/client` cookies.
- **Numeric Precision & Migrations**: Use `BIGINT` (`mode: 'number'`) for token usage ledger counters (`token_usage_ledger`). Keep all DDL statements in `apps/cloud/src/db/index.ts` (`ensureSchema()`) strictly idempotent (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`) so both PGlite tests and production Postgres migrate safely.
- **Test Isolation**: Never pollute PGlite unit/integration tests with unrequested background tasks or automations; gate production-only bootstrapper hooks behind explicit opt-in or non-PGlite driver checks.
- **Learning Signal Noise Boundary**: Any code that mines user-role text for corrections, steers, or learning signals (`cleanDialogueTurns`, `inspectLearningSignals`, future digests) must gate through the single `isSystemWakeupOrProbeNoise` export in `apps/cloud/src/learning/pipeline.ts`. Never add ad hoc `startsWith` prefix lists for `[云端 ...]` / `[SUBTASK_EVENT]` / `【CC-AGENT 定时...】` wakeups elsewhere; extend `SYSTEM_WAKE_PREFIX_RE` / `PROBE_NOISE_RE` there and cover it in `learning-cleaning-pipeline.test.ts`.

## 3. Cross-Harness Execution, Adapters & Quota Isolation

- **Effort & Model Parity**: Always clamp reasoning effort via `clampEffortForModel` when switching harnesses across mismatched effort ladders (`off/low/medium/high/xhigh/max`). Never silently substitute an explicitly requested `harness`, `channelId`, or `model`.
- **Handoff & Scratch Isolation**: Preserve verbatim `/handoff` and 16k-token dynamic Portable Handoff budgets. Keep `.agents/task/` git-excluded for ephemeral task scratch/handoff artifacts, while keeping `.agents/rules/` and `.agents/skills/` version-controlled for cross-harness reuse.
- **Long-Running & Resident Sessions**: Never assume idle CLI subprocesses remain resident; rely on stateless `resume` wakeups (`D39`) and Cloud-persisted `automations` (`wake_task` / `watchdog_task`). Resident evolution tasks must remain protected from accidental bulk-archiving and rotate context cleanly via portable handoff before hitting context window limits.
- **Modular Adapter & Quota Rules**:
  - `.agents/rules/adapters-and-acp-lifecycle.md` — Codex custom-channel 370k token bloat guard, Antigravity ACP `session/set_model` effort-suffix normalization & `-32602` same-model suffix fallback, ACP activity watchdog & post-idle wakeup protection, Windows `.cmd` shim / newest Droid binary / Codex writer lock & ConPTY hygiene, ghost transcript filtering, and `detectedEffort` fidelity.
  - `.agents/rules/cross-subscription-and-quota-isolation.md` — `list_agents`-first cross-subscription MCP discovery, exact user model fidelity, custom-provider `Free` quota overwrite guard, per-host & dual-pool isolation, `external_resumed` dedup/TPS hygiene, and multi-hop relay/permission propagation.
  - `.agents/rules/watchdog-lifecycle-and-quota-aware-resume.md` — Process/global-scoped watchdog timers, live `429` probe before returning to a recovered subscription, stop-cause evidence on resume, and ledger-first cross-harness takeover.

## 4. Web & Mobile PWA Interaction Invariants

- **Dual-Viewport Reachability**: Every layout or modal change must preserve both Desktop and Mobile PWA (`320px` / `375px`) usability without horizontal overflow or clipped primary CTAs.
- **Mobile Navigation Dock Invariant**: Keep `.v5-mobile-icon-dock` at exactly 5 direct children (`iconFirstUnified.test.tsx`); place new secondary tabs inside existing workspace panels (e.g., `AutomationsUsagePage`).
- **Modal & Input Hygiene**: Prevent right-edge `scrollbar-gutter` blank strips on global modals; guard `Enter` submit/escape handlers against IME composition (`e.nativeEvent.isComposing || e.keyCode === 229`); lock backdrop touch-scroll cleanly on mobile sheets/drawers.
- **Modular Frontend & Mobile Rules**:
  - `.agents/rules/composer-queue-and-streaming-stability.md` — `QueueTray` monotonic revision guard & polling-storm prevention, `[SUBTASK_EVENT]` system-wakeup isolation & live `session.steer` delivery, mobile touch/IME send & archive convergence, bounded tail pagination & `seq` stream ordering.
  - `.agents/rules/mobile-safari-and-theme-craft.md` — `@media (hover: hover)` double-tap guard, bottom-sheet scroll isolation, synchronous swipe `ref` tracking, `320px`/`375px` popover clamping, modal `scrollbar-gutter` hygiene, 6-theme WCAG AA contrast, `/sw.js?v=...` cache busting, and `<512MB` Web builds.
  - `.agents/rules/fine-grained-ux-and-hierarchy.md` — Zero-loss drafts & Stash swap, Pull-Into-Composer `QueueTray` & mobile collapsed bar, CJK/punctuation `@`/`$`/`!`/`！` triggers, one-step `ModelPicker` standby switch, V6 3-tier Sidebar & 4-menu `SettingsModal` (`scrollTop=0` + dirty guard), and `data-tip` XOR `title` tooltip exclusivity.
  - `.agents/rules/interaction-boundaries-and-micro-cues.md` — `useModalFocus` focus restoration & busy Esc lock, child `Escape` capture isolation (`StudioSelect`/`BaseBranchPicker`/`useConfirmArm`), honest `ApprovalCard`/`QuestionCard` receipts, `noValidate`+`step="any"` form safety, `formatUiError`/`formatShortcutForOs`, 3-toast cap, and retry `StatePanel`/quota flooring guards.

## 5. Verification & Deployment

- **Tiered Inner-Loop vs. Milestone/Release Verification**: During slice iteration, run fast targeted module tests (`vitest run <changed>` / `go test ./internal/<pkg>`), static/type checks, and Two-Axis code review first; reserve full workspace suites and multi-viewport browser E2E for milestone, pre-merge, or pre-deploy gates (never `O(N^2)` full browser E2E per micro-edit).
- Run full local verification before deploying:
  - `pnpm protocol:check`
  - `pnpm typecheck`
  - `pnpm test`
  - `(cd host && go test ./...)`
- Deploy production Cloud, Web, and 3-platform `cc-host` binaries via `./scripts/deploy-prebuilt.sh` (local build + lightweight rsync) so small VPS instances never OOM.
- **Host Version Parity**: Whenever bumping `HostVersion` in `host/cmd/cc-host/main.go`, always update `LATEST_HOST_VERSION` in `apps/web/src/features/settings/SettingsPage.tsx` (and fixtures in `SettingsPage.test.tsx`).

## 6. Continuous Learning, Playbooks & Self-Optimization

- **AGENTS.md Write Safety**: `record_learning(apply: true, targetPath: "AGENTS.md")` must never replace the curated shared rules file with a fragment. `syncLearningToHost` treats only content starting with `<coding_guidelines>` / `<!--` / `---` / `# ` as a full document; anything else is merged idempotently via `mergeLearningFragmentIntoAgentsMd` (`apps/cloud/src/learning/agentsMdMerge.ts`), and the write is aborted (not overwritten) when the current file cannot be read for a reason other than "not found".
- **Core Learning & Self-Optimization Skills**:
  - `.agents/skills/learn/SKILL.md` (`/learn`) — Distill reusable Rules (`AGENTS.md` / `.agents/rules/<slug>.md`) and Skills (`.agents/skills/<slug>/SKILL.md`) whenever fixing bugs, resolving regressions, or receiving user corrections.
  - `.agents/skills/cc-agent-self-optimize/SKILL.md` — Run reactive feedback fixing and **6-dimension** rotating global scans (including `web-visible-ui-ux` visible UI/interaction upgrades and `detail-and-boundary-completeness`, the 6-Boundary Completeness Stress Audit) in the Resident Feedback & Self-Optimization Session (`CC-AGENT 问题反馈与自进化管家`) via `cc_agent` MCP tools `inspect_learning_signals`, `list_learnings`, `record_learning`, and `report_issue_to_resident`.
- **Feature Detail & 6-Boundary Completeness Gate**:
  - Single happy-path feature requests implicitly require full lifecycle coverage across **6 boundaries**: (1) input/empty/extreme/IME/stale-data edge cases, (2) quota-exhaustion/timeout/network-jitter/disconnect fallback & recovery chains, (3) cross-page/cross-session/concurrent-write state consistency, (4) reload/restart/migration/rollback idempotency, (5) dual-viewport (`Desktop + 320px/375px` mobile) & 6-theme visual integrity, and (6) secret/scope/destructive-action safety. Apply `~/.agents/skills/scenario-and-boundary-completeness/SKILL.md` and `~/.agents/skills/micro-spec-and-tiered-verification/SKILL.md` (7-state `Zero-Stub` micro-specs + Fake-Timer inner-loop tests + milestone-batched E2E) before finishing non-trivial feature work.
- **RSI Dual-Agent Evolution Governance**:
  - Every `record_learning` mutation writes a versioned snapshot (`learning_revisions`) with 1-click rollback, applies semantic overlap merging (`SkillFlow` anti-fragmentation), and enforces hard Turn-1 core slot budgets (`4 / 5 / 5`, overflow auto-demoted to `domain_triggered`) coupled with `session_learning_attributions` Bayesian utility scoring (`Recuris`) and `harness_routing_priors` cross-harness contrastive routing (`MGM`).
  - Universal Project Self-Optimization (`project_optimization_configs` / `project_optimization_runs` / `project_optimization_findings` / `project_feature_nodes`) supports any registered repository via a **Full-Stack Feature Tree Entrypoint** (built-in 6-domain × 19-node vertical tree for `CC-AGENT` + automatic 2-level tree synthesis for third-party repos, scheduled by unscanned cold-zone priority + live error/correction signals & open findings with automatic 24h `healthy_cooldown` and `consec_patch_count >= 3` `consolidate_arch` escalation), a **6-Role Separation-of-Concerns Multi-Agent Pipeline** (`① scanner` → `② architect` → `③ implementer` ⇄ `④ reviewer` ⇄ `⑤ tester` → `⑥ evolver` in fresh isolated contexts over one shared `git worktree`, with `HEALTHY_NOOP` instant early-stop, max `2` rework rounds, per-role model overrides + `429`/failure fallback retry, and module-targeted inner-loop tests via `WEB_MODULE_DEFAULT_TEST_SUITES` / `CLOUD_MODULE_DEFAULT_TEST_SUITES`), non-destructive pre-run remote baseline alignment (`WorktreeCreateCommand.syncRemote` -> `synced`/`fast_forwarded`/`branched_from_origin`/`local_ahead`/`diverged`), decoupled read-only broad discovery scans (`global-broad-discovery` populating a deduplicated Findings Backlog), and 4 Combined Metrics Gates (Diff/Sensitive File -> Declarative Invariants, Secrets & visible-UI production guard -> Patch Budget -> Executable `git.worktree.verify`), routing visible UI upgrades (`ui_ux`), cross-module architectural consolidations (`arch_consolidation`), and diverged baselines to `review_card` confirmation cards with 6-role receipts + 3-tier Unified Diff (worktree -> offline `diffSnapshot` -> Host `git log` commit fallback), while auto-merging verified low-risk backend/boundary fixes under `auto_merge_low_risk`. Cross-project isomorphic rules (`>= 2` distinct canonical repositories via `canonicalProjectRepoKey`, collapsing multi-host copies of the same repo) promote automatically into global `domain_triggered` memory, and promoted skills must emit valid single-line YAML frontmatter.
- **Domain Diagnostic & Audit Skills**:
  - `.agents/skills/pwa-dual-viewport-audit/SKILL.md` — Desktop + Mobile (`320px`/`375px`), V6 hierarchy, zero-loss drafts, Escape/focus isolation, 6-theme, and boundary audit checklist for `apps/web`.
  - `.agents/skills/cross-harness-adapter-debug/SKILL.md` — Go Host CLI adapter, ACP watchdog, writer lock, scanner, and quota pool diagnostic runbook.
</coding_guidelines>
