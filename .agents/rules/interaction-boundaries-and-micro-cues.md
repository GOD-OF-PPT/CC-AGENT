# Interaction Boundaries, Focus/Escape Isolation & Micro-Cues

Distilled from CC-AGENT boundary hardening and micro-interaction cues (`d27d027`, `d31adc8`, `bdf6054`, `InteractionBoundaries.test.tsx`, `ComposerAndSettingsInteractions.test.tsx`, `UxHierarchyPolishV6.test.tsx`).

## 1. Focus Restoration, Busy Esc Lock & Child `Escape` Capture

- Use `useModalFocus` across modals and sheets to restore focus to the triggering element on close and ignore `Escape` while `canClose === false` (e.g., `ApprovalSheet` mid-submission).
- Inner popovers and controls — `StudioSelect` (with character typeahead, `Home`/`End`, and auto-close on `disabled`), `BaseBranchPicker`, `useConfirmArm` two-step inline confirmation, and empty `/` composer popovers — must capture and consume `Escape` so dismissing an inner control never closes the parent modal.

## 2. Honest Card Receipts & Form Input Defensiveness

- Reset `ApprovalCard` draft rejection notes and inline errors whenever `approval.id` changes, even when React reuses the mounted component instance.
- `QuestionCard` must distinguish `未作答（已过期）`, `待处理（只读）`, `已跳过`, and real `✓ 已回答` receipts — never mislabeling expired or skipped prompts as answered, and always masking `isSecret` answers as `••••••`.
- Set `noValidate` + `step="any"` on USD budget inputs so both integers (`50`) and decimals submit without browser `stepMismatch` blocks; keep channel enable toggles visible for `authMode="none"`; display explicit overwrite warnings with one-click undo before replacing existing lists (e.g., Custom Headers).

## 3. Localized Errors, OS Shortcuts, Toast Cap & View Recovery

- Localize timeouts, network drops, HTTP statuses, CSRF expiry, and WebAuthn errors via `formatUiError` / `formatWebAuthnUiError`; adapt keyboard glyphs to the host OS via `formatShortcutForOs` (`⌘⇧P` on macOS vs `Ctrl+Shift+P` on Windows/Linux).
- Cap `ToastHost` at the latest 3 visible toasts, using `role="alert"` + `aria-live="assertive"` for errors and `role="status"` + `aria-live="polite"` otherwise.
- Never leave views stuck in a loading state on fetch failure: surface retry `StatePanel` / recovery actions in `PlanApprovalPage` (also blocking circular `dependsOn` dependencies), `TaskTimelinePage`, and `MermaidBlock` (`重试渲染`), and guard `DiffReviewView` against binary/malformed files lacking `lines`.
- Floor near-100% quota (`99.6% -> 99%`) so active quotas never prematurely mark `exhausted`, render `即将重置` at/past reset time, and never mix weekly remaining% with 5h used%.
