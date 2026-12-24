---
name: pwa-dual-viewport-audit
description: Audit CC-AGENT Web/Mobile PWA UI, V6 hierarchy, drafts, Escape/focus isolation, modals, and 6 themes. Use when editing apps/web UX or CSS.
argument-hint: "需要重点审计哪个页面、弹窗或移动端交互？（选填）"
---

# PWA Dual-Viewport & Fine-Grained Interaction Audit

Run this checklist before shipping UI, CSS, modal, composer, settings, or theme edits in `apps/web`.

## 1. Structural & V6 Hierarchy Invariants

1. Verify `.v5-mobile-icon-dock` keeps **exact 5 direct children**; mount secondary views inside existing workspaces (e.g., `AutomationsUsagePage`).
2. Keep Sidebar 3-tier layout (CTAs → mode/count → collapsed-by-default desktop filters + `重置筛选`), `SettingsModal` 4-menu consolidation (`scrollTop = 0` on tab switch + dirty-close `ConfirmModal`), and primary CTA reachability at `1280px`, `375px`, and `320px`.
3. Enforce tooltip exclusivity (`data-tip` XOR `title`) on collapsed `52px` `.v5-desktop-mini-rail` buttons and at most 1 badge per `JumpPaletteModal` row.

## 2. Modal Geometry, Focus & Escape Isolation

1. Keep `scrollbar-gutter: stable` off `overflow: hidden` `.v3-modal-card`; keep `6px` overlay scrollbars strictly on inner `.v3-modal-scroll-body` and lock backdrop touch-scroll on bottom sheets/drawers.
2. Clamp anchored popovers (`hostMenu`, `themePreset`, slash/mention menus) inside `320px`/`375px` viewport bounds.
3. Verify `useModalFocus` restores trigger focus and honors `canClose` (busy Esc lock); confirm `StudioSelect`, `BaseBranchPicker`, `useConfirmArm`, and empty `/` popovers capture `Escape` without closing parent modals.

## 3. Drafts, Triggers, Touch/IME & Queue Stability

1. Guard keyboard shortcuts with `e.nativeEvent.isComposing || e.keyCode === 229`; never block mobile IME commit with unconditional `pointerdown` `preventDefault()` on send buttons. Sweep every text-input Enter handler, not just the Composer: `cd apps/web/src && for f in $(rg -l "key === 'Enter'" --glob '*.tsx' . | grep -v test); do rg -q "isComposing|keyCode === 229" "$f" || echo "$f"; done` must list only non-input `role="button"` toggles.
4. Never derive list-item ids from `array.length + 1` when rows can be removed (`GoalHudPanel` `allocateCriterionId`): a surviving higher id collides and toggle/remove then hits two rows.
2. Confirm mobile `/` quick-picker preserves existing drafts, Stash restore swaps unsent drafts, `QueueTray` collapses on mobile, uses Pull-Into-Composer editing with monotonic revision protection, and hides `[SUBTASK_EVENT]` / `[CROSS_SESSION]` / `[ACCEPTANCE_]` system wakeups.
3. Wrap hover styles in `@media (hover: hover)`, track swipe `dx` via synchronous `ref`, and verify CJK/punctuation `@`/`$` triggers exclude emails, currency, and Unix paths.

## 4. Honest Receipts, Recovery Boundaries & Themes

1. Confirm `ApprovalCard` resets notes on `approval.id` change, `QuestionCard` separates expired/readonly/skipped/answered (`isSecret` masked), `ToastHost` caps at 3 toasts, and failed views (`PlanApprovalPage`, `TaskTimelinePage`, `MermaidBlock`, `DiffReviewView`) show retry/fallback states.
2. Audit WCAG AA contrast across all 6 themes, bump `/sw.js?v=...` when SW caching changes, and keep `mermaid` lazy-loaded (`<512MB` RAM).

## 5. Targeted Verification

```bash
pnpm --filter @cc-agent/web typecheck
pnpm --filter @cc-agent/web exec vitest run \
  src/components/layout/iconFirstUnified.test.tsx \
  src/features/workbench/QueueTrayStability.test.tsx \
  src/features/workbench/ComposerAndSettingsInteractions.test.tsx \
  src/features/workbench/InteractionBoundaries.test.tsx \
  src/features/workbench/UxHierarchyPolishV6.test.tsx \
  src/features/workbench/LearnAndResidentFeedback.test.tsx \
  src/features/workbench/composer/GoalHudPanel.test.tsx \
  src/features/settings/SettingsPage.test.tsx
```

Reference rules: `.agents/rules/composer-queue-and-streaming-stability.md`, `.agents/rules/mobile-safari-and-theme-craft.md`, `.agents/rules/fine-grained-ux-and-hierarchy.md`, `.agents/rules/interaction-boundaries-and-micro-cues.md`.
