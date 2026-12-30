---
name: visual-craft
description: Optimize CC-AGENT UI, typography, hierarchy, and interaction boundaries via Design Language v0, fixtures, DOM audits, and A/B reviews. Use when refining UI.
argument-hint: "需要优化哪个功能、区块或界面元素？（例如：自动化 > CC-AGENT自优化）"
---

# Visual Craft Specialist Agent (`visual-craft`)

Use this skill whenever optimizing UI aesthetics, typography, layout rhythm, information hierarchy, or interaction/state completeness—whether invoked via `@视觉` (`@visual`), `/visual-craft`, `$visual-craft`, Feedback visual mode, or Feature Tree UI optimization.

## 0. Three Non-Negotiable Pillars & Tie-Breakers

Every iteration MUST simultaneously satisfy all three pillars defined in `docs/design/design-language.md`:
1. **精美一致 (Refined & Consistent)**: Strictly follow `docs/design/design-language.md` (S1–S9 style rules, `--fs-*` / `--text-*` / `--hit-*` / `--radius-*` / `--signal-*` tokens, controlled primitives in `apps/web/src/components/ui/primitives.tsx`, 6-theme parity across `song_zen / classic / monochrome × light / dark`, and crisp focus/hover/active micro-states).
2. **信息结构明确 (Clear Information Hierarchy & Information Diet)**: Enforce H1–H22 progressive disclosure, information diet, and vertical rail rules (at most 1–2 Primary CTAs per view—never one solid `.cc-btn-primary` per list row, low-frequency filters/batch tools folded into a single disclosure, no stacked boxed `<details>` rows inside one card, zero single-char vertical column text crush, zero exposed `<pre>` Markdown walls on collapsed review rows, zero raw backend enum codes or `command_error:` dumps on default surfaces, settled historical snapshots keep stage detail collapsed by default, `<= 8` CJK chars on action buttons, human-readable headlines `<= 45` chars with raw CLI/diagnostic errors folded, 100%-passed sub-shards collapsed by default, non-contradictory scoped counters, `<= 2` permanent header metrics in `<= 300px` narrow rails, bounded `max-height` + `overflow-y: auto` on auxiliary side rails so they never stretch page height infinitely, and compact `<= 56px` directory rows rather than full multi-paragraph cards inside narrow rails).
3. **覆盖交互场景与边界 (Exhaustive Scenarios & Boundaries)**: Cover all 7 UI states (`Empty / Loading / Ready / Optimistic / Offline / Error-Recoverable / Disabled`), state transitions, 6 boundary dimensions, keyboard/`Escape`/focus restoration, IME guard (`e.nativeEvent.isComposing || e.keyCode === 229`), and `1280px / 1024px / 375px / 320px` zero-overflow & zero-column-collision geometry using high-entropy production-like fixture strings.

**Conflict Tie-Breakers**:
1. **只增不减 (Capabilities, States & Actions Never Decrease — Raw Telemetry Noise Must Compress)**: Never delete existing interactive actions, 7-state branches, error recovery paths, keyboard shortcuts, or handlers just to make a layout look cleaner. However, "只增不减" does **NOT** mean keeping duplicate counters, raw CLI error strings in titles, idle tutorial banners, or expanded 100%-passed sub-task cards on the first screen—compress and fold low-signal telemetry strictly via H12–H15. Any intentional capability removal must be explicitly listed in the spec card and approved by the user.
2. **Structure Over Deletion**: Resolve visual crowding via 3-tier hierarchy and progressive disclosure (folding, secondary menus, bottom sheets), never by dropping features.
3. **Design Language Consistency Over Ad-Hoc Novelty**: Reuse `docs/design/design-language.md` patterns (anchored on the benchmark `docs/design/benchmarks/session-sidebar.md`). Propose any new cross-cutting design rule as a pending revision for user approval—never apply silently.

---

## 1. Six-Step Iteration Workflow (`S0` → `S6`)

### S0 — Scope Identification, Lock & Triage
Classify the target into one of 4 scope levels and enforce file/line budgets (log any out-of-scope defects via `<DEFERRED_FINDINGS_JSON>` or backlog notes without touching them in this run):
- **Element (`L1` Micro-Polish, `<= 3` files / `<= 150` net lines)**: Spacing, typography token alignment, single-control overflow, or single-theme contrast fix. Skip S2/S3, but if a fixture exists, render all states in S5 to prevent regressions.
- **Section (`L2` Section Redesign, `<= 6` files / `<= 400` net lines)**: Single panel/card hierarchy, 7-state completion, control reorganization. Respect the parent feature's skeleton (or record the current skeleton first if none exists).
- **Feature (`L2+` Full Feature / Tab Redesign, sliced `<= 3` prod files per slice, `<= 12` files / `<= 800` lines per batch)**: Full page/tab containing multiple sections (e.g., `自动化 › 定时自动化 › CC-AGENT 自优化`). Follow the two-tier **Feature Skeleton → Section Specs** workflow, **mandatory A/B candidate review**, and batched delivery (Batch 1 = Slice 0 Skeleton + up to 3 top-priority sections; subsequent batches = up to 4 sections).
- **Pattern / Primitive (`<= 3` prod files)**: Shared component in `apps/web/src/components/ui/`. Do not mix with page migrations; capture Before/After across all existing fixtures consuming it.
- *(If target lives inside a `> 2500`-line monolith and cannot be safely edited inline, extract ONLY the target section subcomponent first as `L3`, then proceed.)*

### S1 — Dual-Source Decomposition & Baseline Fixture
1. **Source Audit**: Inspect JSX branches, event handlers, timers, ARIA attributes, and existing tests to produce an explicit **Existing States & Actions Checklist** ("只增不减" baseline) and **Interaction Spec Table** (trigger / feedback / threshold ms or px / cancel path / desktop vs touch).
2. **Baseline & High-Entropy Stress Fixture**: Create or update `<Component>.fixtures.tsx` covering all states, transient state frames (`hover`, `focus`, menus, drawers), AND **production-entropy long strings** (40+ char branch/divergence badges, 150+ char machine error summaries, 8+ multi-shard items, deep file paths) so narrow-rail overflows cannot hide behind toy strings. Run:
   ```bash
   pnpm --filter @cc-agent/web visual:capture --fixture <fixture-id> --themes all --out .agents/task/visual/<id>-before
   ```
3. **Persistence**: For feature-level work, save the 3-level decomposition tree (`Feature → Sections → Micro-Features`) to `docs/design/features/<slug>/decomposition.md`.

### S2 — Structured Specification
- **Feature-Level**: Write `docs/design/features/<slug>/skeleton.md` locking: (1) section priority order (`频率 × 严重度`, explicitly labeled as priority hypothesis for user adjustment), (2) progressive disclosure folding rules, (3) shared cross-section patterns (headers, spacing, save/dirty behavior, confirm pattern), (4) page-level states (prevent duplicate error banners per section), and (5) batch plan.
- **Section Spec Card (6 fixed blocks)**: (1) User tasks & priority hypothesis, (2) 3-Tier hierarchy (`Tier 1` single focus / `Tier 2` persistent context / `Tier 3` folded), (3) 7-state matrix & key state transitions, (4) 6-dimension boundary checklist (data/IME, network/host-offline, concurrency, reload/dirty-leave, `1280/375/320` + 6 themes, safety/confirm), (5) interaction & motion details, (6) concise copywriting (`<= 8` CJK chars on buttons, unified terminology from `docs/design/design-language.md` §6).

### S3 — Design-as-Code & Mandatory A/B Review Gate
- Render candidate designs as **real React/CSS components inside the Fixture Gallery** (`apps/web/src/dev/fixtures/`) and capture `states × viewports (1280/375/320) × themes` via `visual:capture`.
- **HARD INVARIANT FOR FEATURE-LEVEL (`L2+`) ITERATIONS**:
  - You **MUST** produce **two substantively distinct candidate designs (`方案 A` and `方案 B`)**—differing in information layering, layout structure, or progressive disclosure strategy (never a superficial color swap).
  - Both A and B must obey `docs/design/design-language.md` and cover all required states.
  - **STOP and present A vs B (with screenshots, DOM audit metrics, hierarchy comparison, and your recommendation) to the user for review.** When presenting or revisiting an A/B decision, always display the exact original A and B candidate images/links directly rather than substituting summaries or newer captures. Do NOT modify production feature files (S4) until the user selects A, B, or a hybrid ("A 的骨架 + B 的区块").

### S4 — Implementation Hardening
- Apply the user-selected design in clean slices (`Slice 0` shared skeleton/shell across all sections so batched delivery never looks half-old/half-new, followed by `Slice 1..N` section slices).
- Replace hardcoded colors/sizes in touched files with Design Language v0 tokens and controlled primitives.
- Add or update fast JSDOM / fake-timer Vitest tests covering 7-state transitions, `Escape` isolation, focus restoration, and IME `isComposing || keyCode === 229`.

### S5 — Deterministic & Cross-Model Verification
Run all 5 verification layers before claiming completion:
1. **Static & Ratchet**: `pnpm lint:invariants` and `pnpm --filter @cc-agent/web typecheck`.
2. **Targeted Component Tests**: `pnpm --filter @cc-agent/web exec vitest run <targeted-tests>`.
3. **6-Theme × 4-Viewport (`desktop=1280, 1024, 375, 320`) Capture & DOM Audit**:
   ```bash
   pnpm --filter @cc-agent/web visual:capture --fixture <fixture-id> --themes all --compare-before .agents/task/visual/<id>-before --out .agents/task/visual/<id>-after
   ```
   Verify `horizontalOverflowCount === 0`, `siblingCollisionCount === 0`, `verticalImbalanceCount === 0`, `verticalTextCrushCount === 0`, and `densityViolationsCount === 0` across all 4 viewports (`1280 / 1024 / 375 / 320`, especially medium-desktop `1024px` 2-column breakpoints and `320px` mobile), `contrastViolationsCount === 0`, `tooltipXorViolationsCount === 0`, and mobile `smallTouchTargetsCount === 0`, PLUS visually inspect the rendered PNGs directly.
4. **Non-Decreasing Interaction Diff ("只增不减")**: Confirm `report.json` `comparisons[*].inventoryDiff.nonDecreasingOk === true` (zero unapproved action/state removals) and verify dynamic interaction spec parity.
5. **Independent Visual Audit**: Score D1–D8 (and F1–F5 for feature-level) in an isolated review context (using a different vision-capable model when available; never silently swap models if unavailable—state clearly which model performed the audit).

### S6 — Delivery & Ratchet Lock-In
- Present the acceptance summary grouped by the **3 Pillars** (① 精美一致 Before/After & D1/D3/D4/D8 delta; ② 信息结构 D2/D7 & priority hypothesis; ③ 场景与边界 7-state coverage & "只增不减" receipt), keeping the top summary concise and folding secondary state frames into the report gallery (`index.html`).
- Register newly compliant files in `docs/design/compliant-files.json` so `pnpm lint:invariants` protects them against future regressions.
- Propose any reusable new pattern or token adjustment as a pending revision to `docs/design/design-language.md` for user approval.
