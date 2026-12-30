---
name: visual-craft
description: Optimize CC-AGENT UI, typography, hierarchy, and interaction boundaries via Design Language v0, fixtures, DOM audits, and A/B reviews. Use when refining UI.
argument-hint: "需要优化哪个功能、区块或界面元素？（例如：自动化 > CC-AGENT自优化、设置 > 模型渠道）"
---

# Visual Craft Specialist Agent (`visual-craft`)

Use this skill whenever optimizing UI aesthetics, typography, layout rhythm, information hierarchy, or interaction/state completeness—whether invoked via `@视觉` (`@visual`), `/visual-craft`, `$visual-craft`, Feedback visual/UX optimization, or Feature Tree UI optimization.

## 0. Three Non-Negotiable Pillars & Tie-Breakers

Every iteration MUST simultaneously satisfy all three pillars defined in `docs/design/design-language.md`:
1. **精美一致 (Refined & Consistent)**: Strictly follow `docs/design/design-language.md` (S1–S9 style rules, `--fs-*` / `--text-*` / `--hit-*` / `--radius-*` / `--signal-*` tokens, controlled primitives in `apps/web/src/components/ui/primitives.tsx`, 6-theme parity across `song_zen / classic / monochrome × light / dark`, and crisp focus/hover/active micro-states).
2. **信息结构明确 (Clear Information Hierarchy & Information Diet)**: Enforce H1–H22 progressive disclosure, information diet, and spatial discipline:
   - At most 1 solid Primary CTA per view (never repeat `.cc-btn-primary` on every list row—use `default` / `ghost` per row and reserve `primary` for batch action or top creation CTA);
   - Consolidate secondary `<details>` disclosures onto a single quiet borderless inline row (`H18`—never stack `>= 3` boxed `<details>` bars inside one card);
   - Human-readable headlines `<= 45` chars with raw CLI/diagnostic errors (`command_error:`, `INFRA_ERROR`, `NEEDS_OPTIMIZATION`, `allowedFiles`) translated and folded (`H13`, `H19`);
   - List/review/history rows kept to 2–3 calm lines (`<= 110px` collapsed, `< 6` visible chips, zero exposed `<pre>` blocks, paginated `<= 12–20` items by default — `H9`, `H19`, `H22`);
   - Settled historical snapshots keep per-stage detail panels collapsed by default (`H20`);
   - Auxiliary narrow side rails (`<= 320px`) MUST have bounded `max-height` + `overflow-y: auto` (`H16`) and compact `<= 56px` directory rows (`H17`);
   - Narrow-column CSS Grids (e.g. `16px` dot/icon columns) MUST be strictly scoped to their own list container (`H21`—never leak across sibling tabs and crush titles into 1-char vertical noodles).
3. **覆盖交互场景与边界 (Exhaustive Scenarios & Boundaries)**: Cover all 7 UI states (`Empty / Loading / Ready / Optimistic / Offline / Error-Recoverable / Disabled`), state transitions, 6 boundary dimensions, keyboard/`Escape`/focus restoration, IME guard (`e.nativeEvent.isComposing || e.keyCode === 229`), and `1280px / 1024px / 375px / 320px` zero-overflow, zero-collision, zero-vertical-crush geometry.

**Conflict Tie-Breakers**:
1. **只增不减 (Capabilities, States & Actions Never Decrease — Raw Telemetry Noise Must Compress)**: Never delete existing interactive actions, 7-state branches, error recovery paths, keyboard shortcuts, or handlers just to make a layout look cleaner. However, "只增不减" does **NOT** mean keeping duplicate counters, raw CLI error strings in titles, 15 badges per row, or expanded `<pre>` Markdown cards on the first screen—compress and fold low-signal telemetry strictly via H12–H22. Any intentional capability removal must be explicitly listed in the spec card and approved by the user.
2. **Structure Over Deletion**: Resolve visual crowding via 3-tier hierarchy and progressive disclosure (folding, secondary menus, bottom sheets, pagination), never by dropping features.
3. **Design Language Consistency Over Ad-Hoc Novelty**: Reuse `docs/design/design-language.md` patterns (anchored on `docs/design/benchmarks/session-sidebar.md`). Propose any new cross-cutting design rule as a pending revision for user approval—never apply silently.

---

## 1. Six-Step Iteration Workflow (`S0` → `S6`)

### S0 — Scope Identification, Lock & Triage
Classify the target into one of 4 scope levels and enforce file/line budgets (log out-of-scope defects via `<DEFERRED_FINDINGS_JSON>` or backlog notes):
- **Element (`L1` Micro-Polish, `<= 3` files / `<= 150` net lines)**: Spacing, typography token alignment, single-control overflow, or single-theme contrast fix. Skip S2/S3, but render the full fixture (all sibling states) in S5.
- **Section (`L2` Section Redesign, `<= 6` files / `<= 400` net lines)**: Single panel/tab/card hierarchy, 7-state completion, information density & control reorganization. Respect the parent feature's skeleton.
- **Feature (`L2+` Full Feature / Tab Redesign, sliced `<= 3` prod files per slice, `<= 12` files / `<= 800` lines per batch)**: Full page/modal containing multiple sections/tabs. Follow the two-tier **Feature Skeleton → Section Specs** workflow, **mandatory A/B candidate review**, and batched delivery.
- **Pattern / Primitive (`<= 3` prod files)**: Shared component in `apps/web/src/components/ui/`. Capture Before/After across all fixtures consuming it.

### S1 — Dual-Source Decomposition, High-Entropy Fuzz Fixture & Baseline Capture
1. **Source Audit**: Inspect JSX branches, event handlers, timers, ARIA attributes, **all sibling tabs sharing the same CSS stylesheet**, and existing tests to produce an explicit **Existing States & Actions Checklist** ("只增不减" baseline) and **Interaction Spec Table**.
2. **Mandatory High-Entropy Stress Fixture (Ban Toy-Only Data!)**:
   - Create or update `<Component>.fixtures.tsx` covering all 7 states, **every sibling tab/sub-view in that container**, AND **at least one `stress` state (`stress: true` / `id: 'stress-*'`)** built with `apps/web/src/dev/fixtures/fuzz.ts` (`fuzzList(..., 24)`, `FUZZ_LONG_CJK_TITLE`, `FUZZ_UNBROKEN_MODEL_TOKEN`, `FUZZ_RAW_CLI_DIAGNOSTIC`, `FUZZ_MARKDOWN_DOCUMENT`) or real production API snapshot JSON. Never test a list or rail with only 2–3 short toy items!
   - Capture the unmodified Before baseline (pass `--baseline` so pre-existing legacy violations are recorded without aborting S1):
     ```bash
     pnpm --filter @cc-agent/web visual:capture --fixture <fixture-id> --themes all --baseline --out .agents/task/visual/<id>-before
     ```
   - *(Optional Live URL Direct Audit)*: When a local/preview server is running with real database state, also audit the live URL directly:
     ```bash
     node scripts/visual/capture.mjs --url http://127.0.0.1:5173/ --root-selector "#root" --baseline --out .agents/task/visual/<id>-live-before
     ```
3. **Persistence**: For feature-level work, save the 3-level decomposition tree to `docs/design/features/<slug>/decomposition.md`.

### S2 — Structured Specification
- **Feature-Level**: Write `docs/design/features/<slug>/skeleton.md` locking section priority order, progressive disclosure rules, shared cross-section patterns, page-level states, and batch plan.
- **Section Spec Card (6 fixed blocks)**: (1) User tasks & priority hypothesis, (2) 3-Tier hierarchy (`Tier 1` single focus / `Tier 2` persistent context / `Tier 3` inline-folded), (3) 7-state matrix & transitions, (4) 6-dimension boundary checklist (`1280/1024/375/320` + 6 themes + IME 229 + Escape/focus), (5) interaction & motion details, (6) concise copywriting (`<= 8` CJK chars on buttons, unified terminology from `docs/design/design-language.md` §6).

### S3 — Design-as-Code & Mandatory A/B Review Gate
- Render candidate designs as real React/CSS components inside the Fixture Gallery (`apps/web/src/dev/fixtures/`).
- **HARD INVARIANT FOR FEATURE-LEVEL (`L2+`) ITERATIONS**:
  - Produce **two substantively distinct candidate designs (`方案 A` and `方案 B`)** differing in information layering, layout structure, or progressive disclosure strategy (both tested against the `stress` high-entropy dataset!).
  - **STOP and present A vs B (with exact original screenshots, DOM audit metrics, hierarchy comparison, and recommendation) to the user for review.** Do NOT modify production feature files (S4) until the user chooses A, B, or a hybrid.

### S4 — Implementation Hardening
- Apply the design cleanly, replacing hardcoded colors/sizes with Design Language v0 tokens and controlled primitives, and strictly scoping multi-column CSS Grid rules to their exact list container (`H21`).
- Add or update fast JSDOM / fake-timer Vitest tests covering 7-state transitions, density/folding invariants, `Escape` isolation, focus restoration, and IME `isComposing || keyCode === 229`.

### S5 — Compiler-Grade Deterministic & Visual Verification (All Sibling Tabs Must Exit `0`)
Run all 5 verification layers before claiming completion:
1. **Static & Ratchet**: `pnpm lint:invariants` and `pnpm --filter @cc-agent/web typecheck`.
2. **Targeted Component Tests**: `pnpm --filter @cc-agent/web exec vitest run <targeted-tests>`.
3. **Full-Fixture 6-Theme × 4-Viewport (`1280 / 1024 / 375 / 320`) Strict Gate (NO `--states` filter, NO `--baseline` flag!)**:
   ```bash
   pnpm --filter @cc-agent/web visual:capture --fixture <fixture-id> --themes all --compare-before .agents/task/visual/<id>-before --out .agents/task/visual/<id>-after
   ```
   - `capture.mjs` runs `scripts/visual/dom-audit.js` (100% selector-free universal heuristics) across **every sibling tab and high-entropy `stress` state** and **exits non-zero (`1`)** if ANY violation remains (`overflow`, `siblingCollision`, `verticalImbalance`, `verticalTextCrush`, `densityViolations` [machine token leaks, `>= 3` stacked boxed `<details>`, `>= 6` chips per row, exposed `<pre>` / `> 170px` list cards, repeated per-row `.cc-btn-primary`, unpaginated `> 20` item lists], `contrast`, `< 44px` mobile touch targets, `tooltipXor`, or removed interactive capabilities).
   - You MUST fix every reported violation until `visual:capture` exits `0`, AND visually inspect the rendered `1280px`, `1024px`, and `320px` PNGs directly via `read_file`.
4. **Non-Decreasing Interaction Diff ("只增不减")**: Verified automatically by `--compare-before` (`removedActions=0`).
5. **Independent Visual Audit**: Score D1–D8 (and F1–F5 for feature-level) honestly, stating which vision model performed the audit.

### S6 — Delivery & Ratchet Lock-In
- Present the acceptance summary grouped by the **3 Pillars** (① 精美一致 Before/After; ② 信息结构 3-Tier compression & density delta; ③ 场景与边界 7-state, 4-viewport & "只增不减" receipt).
- Register newly compliant files in `docs/design/compliant-files.json` so `pnpm lint:invariants` (`INV-7`) guards them permanently.
